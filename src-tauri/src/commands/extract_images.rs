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

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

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
pub fn extract_pdf_markdown(
    path: &str,
    media_dest_dir: Option<&Path>,
    media_url_prefix: &str,
    options: &ExtractOptions,
) -> Result<String, String> {
    use pdfium_render::prelude::*;

    crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
    if let Some(dest_dir) = media_dest_dir {
        crate::fs_scope::assert_path(dest_dir, crate::fs_scope::Access::Write)?;
    }

    let _guard = crate::commands::fs::lock_pdfium();
    let pdfium = match crate::commands::fs::pdfium() {
        Ok(instance) => instance,
        Err(pdfium_err) => {
            drop(_guard);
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

        let page_text = page
            .text()
            .map_err(|e| format!("Page {page_num} text extraction failed in '{path}': {e}"))?;
        out.push_str(&page_text.all());
        // Single trailing newline so the next block starts on its own
        // line; the `\n\n` separator before the next `## Page` heading
        // gets prepended by the loop entry above.
        out.push('\n');

        // Skip image extraction when the caller didn't supply a
        // destination — no point burning pdfium cycles to throw the
        // pixels away.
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
            let width = dyn_img.width();
            let height = dyn_img.height();
            if width < options.min_width || height < options.min_height {
                continue;
            }
            let mut png_bytes: Vec<u8> = Vec::new();
            if let Err(e) = dyn_img.write_to(
                &mut std::io::Cursor::new(&mut png_bytes),
                image::ImageFormat::Png,
            ) {
                log::warn!("[extract_pdf_markdown] page {page_num} PNG encode failed: {e}");
                continue;
            }
            idx += 1;
            let file_name = format!("img-{idx}.png");
            // `dest_dir_relative_to` is unused here (we don't need a
            // rel_path return — the markdown uses media_url_prefix);
            // pass dest_dir for both args so save_one_image's
            // strip_prefix is a no-op.
            if let Err(e) = save_one_image(&png_bytes, dest_dir, dest_dir, &file_name) {
                log::warn!("[extract_pdf_markdown] page {page_num} save failed: {e}");
                continue;
            }
            total_saved += 1;
            // Empty alt-text on purpose: until the vision-caption
            // helper lands (Phase 3a) we have nothing meaningful to
            // put there, and a placeholder like "image" or the file
            // name only adds noise to the LLM and to screen readers.
            page_image_md.push(format!("![]({prefix}/{file_name})"));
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
        .map_err(|e| format!("Failed to read zip entry '{entry_name}': {e}"))?;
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
                .map_err(|e| format!("create_dir_all '{}': {e}", clean_dest_dir.display()))?;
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

    std::fs::write(&abs, bytes).map_err(|e| format!("write '{}': {e}", abs.display()))?;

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

/// 仅在 `PDFIUM_LOCK` 保护下提取单批页面的原始位图（块结束时先 drop `doc` 再释放锁）。
#[allow(clippy::too_many_arguments)]
fn extract_pdf_batch_raw_images(
    path: &str,
    batch_start: pdfium_render::prelude::PdfPageIndex,
    batch_pages_limit: pdfium_render::prelude::PdfPageIndex,
    batch_cap: usize,
    options: &ExtractOptions,
    total_pages: &mut Option<pdfium_render::prelude::PdfPageIndex>,
    stats: &mut PdfExtractStats,
) -> Result<(Vec<RawPdfPageImages>, pdfium_render::prelude::PdfPageIndex), String> {
    use pdfium_render::prelude::*;

    let _guard = crate::commands::fs::lock_pdfium();
    let pdfium = crate::commands::fs::pdfium()?;
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|e| format!("Failed to open PDF '{path}': {e}"))?;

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
pub fn extract_and_save_pdf_images(
    app: Option<&AppHandle>,
    path: &str,
    dest_dir: &Path,
    rel_to: &Path,
    options: &ExtractOptions,
) -> Result<Vec<SavedImage>, String> {
    use pdfium_render::prelude::PdfPageIndex;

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
        let (batch_pages, next_batch_start) = extract_pdf_batch_raw_images(
            path,
            batch_start,
            PDF_LOCK_BATCH_PAGES,
            batch_cap,
            options,
            &mut total_pages,
            &mut stats,
        )?;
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
pub fn extract_and_save_office_images(
    app: Option<&AppHandle>,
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

    let file = File::open(path).map_err(|e| format!("Failed to open '{path}': {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Failed to read zip '{path}': {e}"))?;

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
pub async fn extract_and_save_pdf_images_cmd(
    app: tauri::AppHandle,
    source_path: String,
    dest_dir: String,
    rel_to: String,
) -> Result<Vec<SavedImage>, String> {
    let app_for_emit = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::panic_guard::run_guarded("extract_and_save_pdf_images", || {
            extract_and_save_pdf_images(
                Some(&app_for_emit),
                &source_path,
                Path::new(&dest_dir),
                Path::new(&rel_to),
                &ExtractOptions::default(),
            )
        })
    })
    .await
    .map_err(|e| format!("extract_and_save_pdf_images blocking task join error: {e}"))?
}

#[tauri::command]
pub async fn extract_and_save_office_images_cmd(
    app: tauri::AppHandle,
    source_path: String,
    dest_dir: String,
    rel_to: String,
) -> Result<Vec<SavedImage>, String> {
    let app_for_emit = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::panic_guard::run_guarded("extract_and_save_office_images", || {
            extract_and_save_office_images(
                Some(&app_for_emit),
                &source_path,
                Path::new(&dest_dir),
                Path::new(&rel_to),
                &ExtractOptions::default(),
            )
        })
    })
    .await
    .map_err(|e| format!("extract_and_save_office_images blocking task join error: {e}"))?
}

// ── Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_media_path_recognizes_pptx_docx_xlsx() {
        assert!(is_media_path("ppt/media/image1.png"));
        assert!(is_media_path("word/media/image2.jpeg"));
        assert!(is_media_path("xl/media/image3.gif"));
        assert!(!is_media_path("ppt/slides/slide1.xml"));
        assert!(!is_media_path("word/document.xml"));
        assert!(!is_media_path("docProps/thumbnail.jpeg"));
    }

    #[test]
    fn guess_mime_from_name_covers_common_formats() {
        assert_eq!(
            guess_mime_from_name("ppt/media/image1.PNG"),
            Some("image/png".to_string())
        );
        assert_eq!(
            guess_mime_from_name("word/media/image2.jpeg"),
            Some("image/jpeg".to_string())
        );
        assert_eq!(
            guess_mime_from_name("ppt/media/image3.jpg"),
            Some("image/jpeg".to_string())
        );
        // Vector formats deliberately rejected — we don't rasterize
        // SVG/EMF/WMF in this phase, surfacing them as strings would
        // mislead the caption pipeline.
        assert_eq!(guess_mime_from_name("ppt/media/foo.svg"), None);
        assert_eq!(guess_mime_from_name("ppt/media/foo.emf"), None);
    }

    #[test]
    fn sha256_hex_is_deterministic_and_64_chars() {
        let h1 = sha256_hex(b"hello world");
        let h2 = sha256_hex(b"hello world");
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        // Known SHA-256 of "hello world".
        assert_eq!(
            h1,
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        );
    }

    #[test]
    fn extract_options_defaults_match_plan() {
        // Plan documents 100×100 / 500 as the v1 defaults. Pinning
        // these here so a casual change is visible.
        let o = ExtractOptions::default();
        assert_eq!(o.min_width, 100);
        assert_eq!(o.min_height, 100);
        assert_eq!(o.max_images, 500);
    }

    #[test]
    fn read_zip_entry_bounded_rejects_oversized_entry_and_tracks_total() {
        use std::io::Write;
        let tmp = std::env::temp_dir().join(format!(
            "nb-extract-img-limit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let zip_path = tmp.join("bomb.pptx");
        {
            let f = File::create(&zip_path).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("ppt/media/image1.png", opts).unwrap();
            w.write_all(&[0u8; 64]).unwrap();
            w.finish().unwrap();
        }
        let mut archive = zip::ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let mut entry = archive.by_index(0).unwrap();
        let mut total = 0u64;
        let err = read_zip_entry_bounded(&mut entry, "ppt/media/image1.png", 32, &mut total, 128)
            .expect_err("超过单条目上限必须拒绝");
        assert!(err.contains("exceeds decompression limit"), "{err}");
        assert_eq!(total, 0);

        drop(entry);
        let mut entry2 = archive.by_index(0).unwrap();
        let mut total2 = 100u64;
        let err2 =
            read_zip_entry_bounded(&mut entry2, "ppt/media/image1.png", 128, &mut total2, 128)
                .expect_err("超过总字节预算必须拒绝");
        assert!(err2.contains("exceeds decompression limit"), "{err2}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extract_images_reject_out_of_scope_paths_fail_closed() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-extract-img-scope-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let in_scope_pdf = tmp.join("source.pdf");
        let in_scope_zip = tmp.join("source.pptx");
        {
            let f = File::create(&in_scope_zip).unwrap();
            let w = zip::ZipWriter::new(f);
            w.finish().unwrap();
        }
        let in_scope_dest = tmp.join("media");
        let opts = ExtractOptions::default();

        #[cfg(windows)]
        let outside_dir = Path::new(r"C:\Windows\System32\niko-extract-scope-deny");
        #[cfg(not(windows))]
        let outside_dir = Path::new("/etc/niko-extract-scope-deny");
        let outside_file = outside_dir.join("doc.bin");
        let outside_file_str = outside_file.to_string_lossy().to_string();
        let in_scope_pdf_str = in_scope_pdf.to_string_lossy().to_string();
        let in_scope_zip_str = in_scope_zip.to_string_lossy().to_string();

        for err in [
            extract_and_save_pdf_images(None, &outside_file_str, &in_scope_dest, &tmp, &opts)
                .expect_err("pdf source out-of-scope must deny"),
            extract_and_save_pdf_images(None, &in_scope_pdf_str, outside_dir, &tmp, &opts)
                .expect_err("pdf dest_dir out-of-scope must deny"),
            extract_and_save_pdf_images(
                None,
                &in_scope_pdf_str,
                &in_scope_dest,
                outside_dir,
                &opts,
            )
            .expect_err("pdf rel_to out-of-scope must deny"),
            extract_and_save_office_images(None, &outside_file_str, &in_scope_dest, &tmp, &opts)
                .expect_err("office source out-of-scope must deny"),
            extract_and_save_office_images(None, &in_scope_zip_str, outside_dir, &tmp, &opts)
                .expect_err("office dest_dir out-of-scope must deny"),
            extract_and_save_office_images(
                None,
                &in_scope_zip_str,
                &in_scope_dest,
                outside_dir,
                &opts,
            )
            .expect_err("office rel_to out-of-scope must deny"),
            extract_pdf_markdown(&outside_file_str, None, "", &opts)
                .expect_err("extract_pdf_markdown source out-of-scope must deny"),
            extract_pdf_markdown(&in_scope_pdf_str, Some(outside_dir), "", &opts)
                .expect_err("extract_pdf_markdown media_dest_dir out-of-scope must deny"),
        ] {
            assert!(
                err.contains("FS_SCOPE_DENIED"),
                "expected FS_SCOPE_DENIED, got: {err}"
            );
        }

        // Empty rel_to remains allowed when source and dest_dir are in scope.
        let empty_rel_res = extract_and_save_office_images(
            None,
            &in_scope_zip_str,
            &in_scope_dest,
            Path::new(""),
            &opts,
        )
        .expect("empty rel_to must not trigger FS_SCOPE_DENIED");
        assert!(empty_rel_res.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn save_one_image_rejects_symlinks_reparse_points_and_unscoped_targets() {
        let tmp = std::env::temp_dir().join(format!(
            "nb-save-img-guard-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let proj = tmp.join("proj");
        let media = proj.join("media");
        let outside = tmp.join("outside");
        std::fs::create_dir_all(&media).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let outside_sentinel = outside.join("sentinel.png");
        std::fs::write(&outside_sentinel, b"keep-intact").unwrap();

        // 1) 未授权目录（关闭测试默认 temp_dir 放行）必须拒绝写盘。
        let ungranted = tmp.join("ungranted_media");
        let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
            save_one_image(b"png-bytes", &ungranted, &tmp, "img-1.png")
                .expect_err("ungranted dest_dir must be denied")
        });
        assert!(scope_err.contains("FS_SCOPE_DENIED"), "{scope_err}");
        assert!(!ungranted.exists());

        // 2) dest_dir 为符号链接/Junction 时必须拒绝。
        let linked_dest_dir = proj.join("linked_media");
        #[cfg(windows)]
        let dir_linked = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&linked_dest_dir)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        #[cfg(not(windows))]
        let dir_linked = std::os::unix::fs::symlink(&outside, &linked_dest_dir).is_ok();
        assert!(dir_linked, "must create directory link for dest_dir test");

        let dir_err = save_one_image(b"pwn", &linked_dest_dir, &proj, "img-1.png")
            .expect_err("symlink/junction dest_dir must be rejected");
        assert!(
            dir_err.contains("symlink")
                || dir_err.contains("reparse")
                || dir_err.contains("FS_SCOPE_DENIED"),
            "{dir_err}"
        );
        assert!(!outside.join("img-1.png").exists());

        // 3) abs 目标为已存在非普通文件（目录 Junction / 非常规文件）时必须拒绝。
        let junction_abs = media.join("img-junction.png");
        #[cfg(windows)]
        let abs_dir_linked = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction_abs)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        #[cfg(not(windows))]
        let abs_dir_linked = std::os::unix::fs::symlink(&outside, &junction_abs).is_ok();
        assert!(abs_dir_linked, "must create directory link at abs target");
        let abs_junction_err = save_one_image(b"pwn", &media, &proj, "img-junction.png")
            .expect_err("symlink/junction abs target must be rejected");
        assert!(
            abs_junction_err.contains("symlink") || abs_junction_err.contains("reparse"),
            "{abs_junction_err}"
        );

        // 4) abs 目标为文件符号链接（若当前系统允许创建文件符号链接）时必须拒绝且不覆写目标文件。
        let file_symlink_abs = media.join("img-link.png");
        #[cfg(windows)]
        let file_linked =
            std::os::windows::fs::symlink_file(&outside_sentinel, &file_symlink_abs).is_ok();
        #[cfg(not(windows))]
        let file_linked = std::os::unix::fs::symlink(&outside_sentinel, &file_symlink_abs).is_ok();
        if file_linked {
            let file_link_err = save_one_image(b"OVERWRITTEN", &media, &proj, "img-link.png")
                .expect_err("file symlink abs target must be rejected");
            assert!(
                file_link_err.contains("symlink") || file_link_err.contains("reparse"),
                "{file_link_err}"
            );
            assert_eq!(std::fs::read(&outside_sentinel).unwrap(), b"keep-intact");
            let _ = std::fs::remove_file(&file_symlink_abs);
        }

        // 5) 正常路径在作用域内可成功写入。
        let (rel, abs_written) = save_one_image(b"good-img", &media, &proj, "img-ok.png")
            .expect("normal in-scope save_one_image should succeed");
        assert_eq!(rel, "media/img-ok.png");
        assert_eq!(std::fs::read(&abs_written).unwrap(), b"good-img");

        #[cfg(windows)]
        {
            let _ = std::fs::remove_dir(&linked_dest_dir);
            let _ = std::fs::remove_dir(&junction_abs);
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
mod w28_coverage_tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w28-img-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(width, height, image::Rgba(color));
        let mut buf = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .expect("encode png");
        buf
    }

    #[test]
    fn dtos_mime_ext_and_hex_helpers_cover_all_variants() {
        let prog = ExtractImagesProgressPayload {
            current: 2,
            total: 5,
            file: "ppt/media/image2.png".into(),
        };
        let prog_clone = prog.clone();
        assert!(format!("{prog_clone:?}").contains("image2.png"));
        let prog_json = serde_json::to_value(&prog).expect("serialize progress");
        assert_eq!(prog_json["current"], 2);
        assert_eq!(prog_json["total"], 5);

        let opts = ExtractOptions::default();
        let opts_clone = opts.clone();
        assert!(format!("{opts_clone:?}").contains("max_images: 500"));

        let saved = SavedImage {
            index: 1,
            mime_type: "image/png".into(),
            page: Some(3),
            width: 120,
            height: 110,
            rel_path: "media/img-1.png".into(),
            abs_path: "/tmp/media/img-1.png".into(),
            sha256: "deadbeef".into(),
        };
        assert!(format!("{saved:?}").contains("img-1.png"));
        let saved_json = serde_json::to_value(&saved).expect("serialize SavedImage");
        assert_eq!(saved_json["mimeType"], "image/png");
        assert_eq!(saved_json["relPath"], "media/img-1.png");
        assert_eq!(saved_json["absPath"], "/tmp/media/img-1.png");

        assert_eq!(
            guess_mime_from_name("xl/media/a.gif").as_deref(),
            Some("image/gif")
        );
        assert_eq!(
            guess_mime_from_name("word/media/a.webp").as_deref(),
            Some("image/webp")
        );
        assert_eq!(
            guess_mime_from_name("ppt/media/a.BMP").as_deref(),
            Some("image/bmp")
        );
        assert_eq!(guess_mime_from_name("ppt/media/no_extension"), None);

        assert_eq!(ext_for_mime("image/png"), "png");
        assert_eq!(ext_for_mime("image/jpeg"), "jpg");
        assert_eq!(ext_for_mime("image/gif"), "gif");
        assert_eq!(ext_for_mime("image/webp"), "webp");
        assert_eq!(ext_for_mime("image/bmp"), "bmp");
        assert_eq!(ext_for_mime("application/octet-stream"), "bin");

        assert_eq!(hex_encode(&[]), "");
        assert_eq!(hex_encode(&[0x00, 0x0f, 0x10, 0xab, 0xff]), "000f10abff");
    }

    #[test]
    fn read_zip_entry_bounded_success_and_pptx_slide_map_edge_cases() {
        let tmp = TempDirGuard::new("rels");
        let zip_path = tmp.path.join("slides.pptx");
        {
            let f = File::create(&zip_path).expect("create zip");
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("ppt/presentation.xml", opts).expect("pres");
            w.write_all(b"<p:presentation/>").expect("w");
            w.start_file("ppt/slides/_rels/slide1.xml.rels", opts)
                .expect("s1");
            w.write_all(
                br#"<Relationships>
                    <Relationship Target="../media/image1.png"/>
                    <Relationship Target="../slideLayouts/slideLayout1.xml"/>
                    <Relationship Target="https://example.com/ext.png"/>
                </Relationships>"#,
            )
            .expect("w");
            w.start_file("ppt/slides/_rels/slide2.xml.rels", opts)
                .expect("s2");
            w.write_all(br#"<R Target="../media/image2.png"/><R Target="../media/unclosed"#)
                .expect("w");
            w.start_file("ppt/slides/_rels/slideNaN.xml.rels", opts)
                .expect("snan");
            w.write_all(br#"<R Target="../media/image3.png"/>"#)
                .expect("w");
            w.start_file("ppt/slides/_rels/slide3.xml.rels", opts)
                .expect("s3");
            w.write_all(&[0xff, 0xfe, 0x00]).expect("invalid utf8");
            w.finish().expect("finish");
        }

        let mut archive = zip::ZipArchive::new(File::open(&zip_path).expect("open")).expect("zip");
        let mut total = 0u64;
        let map = build_pptx_media_slide_map(&mut archive, &mut total).expect("slide map");
        assert!(total > 0);
        assert_eq!(map.get("ppt/media/image1.png"), Some(&Some(1)));
        assert_eq!(map.get("ppt/media/image2.png"), Some(&Some(2)));
        assert_eq!(map.get("ppt/media/image3.png"), Some(&None));
        assert!(!map.contains_key("ppt/slideLayouts/slideLayout1.xml"));

        let mut pres = archive.by_name("ppt/presentation.xml").expect("pres");
        let mut read_total = 0u64;
        let bytes =
            read_zip_entry_bounded(&mut pres, "ppt/presentation.xml", 128, &mut read_total, 256)
                .expect("bounded read ok");
        assert_eq!(bytes, b"<p:presentation/>");
        assert_eq!(read_total, bytes.len() as u64);
    }

    #[test]
    fn extract_and_save_office_images_pptx_docx_cap_and_errors() {
        let tmp = TempDirGuard::new("office");
        let big_png_a = make_png(120, 110, [255, 0, 0, 255]);
        let big_png_b = make_png(130, 115, [0, 255, 0, 255]);
        let small_png = make_png(16, 16, [0, 0, 255, 255]);

        let pptx_path = tmp.path.join("deck.pptx");
        {
            let f = File::create(&pptx_path).expect("create pptx");
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("ppt/presentation.xml", opts).expect("pres");
            w.write_all(b"<p/>").expect("w");
            w.start_file("ppt/slides/_rels/slide2.xml.rels", opts)
                .expect("rels");
            w.write_all(br#"<R Target="../media/a.png"/>"#).expect("w");
            w.start_file("ppt/media/icon.svg", opts).expect("svg");
            w.write_all(b"<svg/>").expect("w");
            w.start_file("ppt/media/corrupt.png", opts)
                .expect("corrupt");
            w.write_all(b"not a png").expect("w");
            w.start_file("ppt/media/tiny.png", opts).expect("tiny");
            w.write_all(&small_png).expect("w");
            w.start_file("ppt/media/a.png", opts).expect("a");
            w.write_all(&big_png_a).expect("w");
            w.start_file("ppt/media/b.png", opts).expect("b");
            w.write_all(&big_png_b).expect("w");
            w.finish().expect("finish");
        }

        let dest = tmp.path.join("wiki").join("media").join("deck");
        let rel_to = tmp.path.join("wiki");
        std::fs::create_dir_all(&rel_to).expect("mkdir wiki");
        let saved = extract_and_save_office_images(
            None,
            &pptx_path.to_string_lossy(),
            &dest,
            &rel_to,
            &ExtractOptions::default(),
        )
        .expect("extract pptx");
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0].index, 1);
        assert_eq!(saved[0].mime_type, "image/png");
        assert_eq!(saved[0].page, Some(2));
        assert_eq!((saved[0].width, saved[0].height), (120, 110));
        assert_eq!(saved[0].rel_path, "media/deck/img-1.png");
        assert_eq!(saved[0].sha256, sha256_hex(&big_png_a));
        assert_eq!(saved[1].page, None);

        // max_images cap stops after 1 saved image.
        let dest_cap = tmp.path.join("cap");
        let capped = extract_and_save_office_images(
            None,
            &pptx_path.to_string_lossy(),
            &dest_cap,
            &tmp.path,
            &ExtractOptions {
                min_width: 100,
                min_height: 100,
                max_images: 1,
            },
        )
        .expect("extract capped");
        assert_eq!(capped.len(), 1);

        // DOCX archive (is_pptx == false) extracts word/media/*.png.
        let docx_path = tmp.path.join("doc.docx");
        {
            let f = File::create(&docx_path).expect("create docx");
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("word/document.xml", opts).expect("doc");
            w.write_all(b"<w/>").expect("w");
            w.start_file("word/media/pic.png", opts).expect("pic");
            w.write_all(&big_png_a).expect("w");
            w.finish().expect("finish");
        }
        let docx_dest = tmp.path.join("docx-out");
        let docx_saved = extract_and_save_office_images(
            None,
            &docx_path.to_string_lossy(),
            &docx_dest,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect("extract docx");
        assert_eq!(docx_saved.len(), 1);
        assert_eq!(docx_saved[0].page, None);

        // Missing file and corrupt non-zip file error paths.
        assert!(extract_and_save_office_images(
            None,
            &tmp.path.join("missing.pptx").to_string_lossy(),
            &docx_dest,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect_err("missing")
        .contains("Failed to open"));

        let bad_zip = tmp.path.join("bad.pptx");
        std::fs::write(&bad_zip, b"not a zip").expect("write");
        assert!(extract_and_save_office_images(
            None,
            &bad_zip.to_string_lossy(),
            &docx_dest,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect_err("bad zip")
        .contains("Failed to read zip"));

        // Entry count exceeding MAX_OFFICE_ZIP_ENTRIES fails closed.
        let many_zip = tmp.path.join("many.pptx");
        {
            let f = File::create(&many_zip).expect("create many");
            let mut w = zip::ZipWriter::new(f);
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for i in 0..=MAX_OFFICE_ZIP_ENTRIES {
                w.start_file(format!("e/{i}"), stored).expect("entry");
            }
            w.finish().expect("finish");
        }
        assert!(extract_and_save_office_images(
            None,
            &many_zip.to_string_lossy(),
            &docx_dest,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .expect_err("too many entries")
        .contains("exceeding limit"));
    }

    #[test]
    fn save_one_image_error_paths_and_pdf_missing_file_errors() {
        let tmp = TempDirGuard::new("save-edge");
        let file_as_dir = tmp.path.join("regular-file");
        std::fs::write(&file_as_dir, b"x").expect("write file");
        assert!(save_one_image(b"img", &file_as_dir, &tmp.path, "a.png")
            .expect_err("non-dir dest")
            .contains("non-directory"));

        // Creates missing dest_dir, overwrites regular file, falls back to file_name when unrelated rel_to.
        let created_dir = tmp.path.join("new-sub").join("media");
        let unrelated = tmp.path.join("other-root");
        let (rel1, abs1) =
            save_one_image(b"v1", &created_dir, &unrelated, "pic.png").expect("save");
        assert_eq!(rel1, "pic.png");
        assert_eq!(std::fs::read(&abs1).expect("read"), b"v1");
        let (rel2, _) =
            save_one_image(b"v2", &created_dir, &tmp.path, "pic.png").expect("overwrite");
        assert_eq!(rel2, "new-sub/media/pic.png");
        assert_eq!(std::fs::read(&abs1).expect("read v2"), b"v2");

        // Existing directory at target file name rejected as non-regular file.
        let sub_as_file = created_dir.join("dir.png");
        std::fs::create_dir_all(&sub_as_file).expect("mkdir");
        assert!(save_one_image(b"v3", &created_dir, &tmp.path, "dir.png")
            .expect_err("dir as file")
            .contains("non-regular file"));

        // Invalid single segment rejected.
        assert!(save_one_image(b"v3", &created_dir, &tmp.path, "../bad.png").is_err());

        // Missing in-scope PDF fails cleanly in both PDF entry points (either pdfium missing or load error).
        let missing_pdf = tmp.path.join("absent.pdf").to_string_lossy().to_string();
        assert!(
            extract_pdf_markdown(&missing_pdf, None, "/media/", &ExtractOptions::default())
                .is_err()
        );
        assert!(extract_and_save_pdf_images(
            None,
            &missing_pdf,
            &created_dir,
            &tmp.path,
            &ExtractOptions::default(),
        )
        .is_err());
    }
}
