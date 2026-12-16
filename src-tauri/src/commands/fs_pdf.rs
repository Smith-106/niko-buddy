// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! PDFium 绑定与 PDF 文本提取，从 `fs.rs` verbatim 下沉（S5 拆分，与
//! `fs_archive.rs` / `fs_office.rs` 同惯例）。
//!
//! 本模块只含 PDF 域：全局 Pdfium 实例、串行化锁、动态库候选路径解析、
//! PDF → markdown 文本提取。Tauri 命令入口（`read_file`/`write_file`/…）
//! 与共享存储助手留在 `fs.rs`，经 `pub use` 重导出保持路径兼容。

use std::io::Read;
use std::path::Path;

use flate2::read::ZlibDecoder;

use super::fs::KNOWLEDGE_DIR;

/// Global PDFium instance — the library prefers a single binding shared
/// across threads over repeatedly binding/unbinding.
static PDFIUM: std::sync::OnceLock<Result<pdfium_render::prelude::Pdfium, String>> =
    std::sync::OnceLock::new();

/// Serializes every PDFium call. PDFium's C library is documented as
/// safe across threads only when no PDFium object is touched from
/// two threads simultaneously — interleaved calls are UB and have
/// caused EXC_BAD_ACCESS segfaults on macOS ARM64 in production.
///
/// This mutex matters because our heavy fs commands are now `async
/// fn`, so Tauri schedules them on the tokio multi-threaded runtime
/// instead of running them on a single thread. Without this lock,
/// two concurrent `read_file`/`extract_*_pdf` calls can land on
/// different worker threads and interleave inside pdfium → crash.
///
/// We use `std::sync::Mutex` (not `tokio::sync::Mutex`) because the
/// lock is acquired *inside* `spawn_blocking`, never held across
/// `.await` — async-aware mutexes would just add overhead for no
/// benefit here.
static PDFIUM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Acquire the PDFium serialization lock. Auto-recovers from poison
/// (a previous panic on a malformed PDF leaves the mutex poisoned,
/// but pdfium has no shared state for that panic to have corrupted —
/// the next caller can safely take the lock and proceed).
pub(crate) fn lock_pdfium() -> std::sync::MutexGuard<'static, ()> {
    PDFIUM_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Additional resource directory hint, set by the Tauri setup() callback
/// once the AppHandle is available. Lets the pdfium resolver find the
/// bundled dylib without re-implementing Tauri's platform-specific
/// resource-dir logic.
pub(crate) static RESOURCE_DIR_HINT: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

/// Called from Tauri's setup() with the resolved resource directory.
/// No-op if already set.
pub fn set_resource_dir_hint(dir: std::path::PathBuf) {
    let _ = RESOURCE_DIR_HINT.set(dir);
}

/// Enumerate plausible locations for the PDFium dynamic library on the
/// current platform. Order from most specific to least:
///   1. `$PDFIUM_DYNAMIC_LIB_PATH` env var (local dev convenience)
///   2. Tauri resource dir (set via setup()) — the authoritative location
///   3. Paths relative to the executable where Tauri's bundler lands
///      resources on each platform (macOS Frameworks / Resources /
///      MacOS dir, Windows sibling, Linux sibling)
///
/// 测试/诊断用：候选路径里是否存在任一 pdfium 动态库（只做文件存在性探测，不 dlopen）。
/// CI 的 mac/ubuntu 作业会把 pdfium 解压到 `src-tauri/pdfium/libpdfium.dylib|so`，
/// 因此该探测与 CI 解包布局对齐后即可让渲染类测试在三平台真实运行。
/// ISS-20260731-002 处置：误报保留——生产零调用，但为 pdf_export 渲染测试的唯一可用性探针
/// （`pdf_export.rs` tests 经 `pdfium_available()` 调用；生产渲染走同源 `pdfium_candidate_paths`）。
/// 新增 allow 零容忍：本条为既有抑制，附因保留，不新增。
#[allow(dead_code)]
pub fn pdfium_dynamic_library_present() -> bool {
    !pdfium_candidate_paths().is_empty()
}

/// Enumerate plausible locations for the PDFium dynamic library on the
/// current platform. Order from most specific to least:
///   1. `$PDFIUM_DYNAMIC_LIB_PATH` env var (local dev convenience)
///   2. Tauri resource dir (set via setup()) — the authoritative location
///   3. Paths relative to the executable where Tauri's bundler lands
///      resources on each platform (macOS Frameworks / Resources /
///      MacOS dir, Windows sibling, Linux sibling)
///   4. OS dynamic loader search path (last resort)
pub(crate) fn pdfium_candidate_paths() -> Vec<String> {
    let mut v: Vec<String> = Vec::new();

    // 源码树内的自带副本（开发 / 测试 / 便携布局）：发布包里若不存在会被自然跳过。
    // dylib/so 两个名字与 CI「Install PDFium binary」步骤的解包目标一致
    // （ci.yml: cp … "src-tauri/pdfium/${{ matrix.pdfium_library }}"）。
    const VENDORED: [&str; 4] = [
        "pdfium/pdfium.dll",
        "pdfium/libpdfium.dll",
        "pdfium/libpdfium.dylib",
        "pdfium/libpdfium.so",
    ];
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    for rel in VENDORED {
        let candidate = manifest_dir.join(rel);
        if candidate.is_file() {
            v.push(candidate.to_string_lossy().into_owned());
        }
    }

    if let Ok(p) = std::env::var("PDFIUM_DYNAMIC_LIB_PATH") {
        v.push(p);
    }

    // Tauri-resolved resource directory (set during setup()).
    //
    // Tauri's `bundle.resources` array form preserves relative paths,
    // so `"pdfium/pdfium.dll"` in tauri.<target>.conf.json lands at
    // `<resource_dir>/pdfium/pdfium.dll` — NOT at the root. Older
    // versions of this function only probed the root, which made
    // Windows installs fail with "Failed to locate Pdfium library"
    // (OS error 126) even though the DLL was in the installer.
    // We now probe both the `pdfium/` subdir (where the current
    // bundle config actually puts it) and the root (in case a future
    // config change flattens it).
    if let Some(resource_dir) = RESOURCE_DIR_HINT.get() {
        let push = |v: &mut Vec<String>, p: std::path::PathBuf| {
            v.push(p.to_string_lossy().into_owned());
        };
        #[cfg(target_os = "macos")]
        {
            push(&mut v, resource_dir.join("pdfium").join("libpdfium.dylib"));
            push(&mut v, resource_dir.join("libpdfium.dylib"));
        }
        #[cfg(target_os = "windows")]
        {
            push(&mut v, resource_dir.join("pdfium").join("pdfium.dll"));
            push(&mut v, resource_dir.join("pdfium").join("libpdfium.dll"));
            push(&mut v, resource_dir.join("pdfium.dll"));
            push(&mut v, resource_dir.join("libpdfium.dll"));
        }
        #[cfg(target_os = "linux")]
        {
            push(&mut v, resource_dir.join("pdfium").join("libpdfium.so"));
            push(&mut v, resource_dir.join("libpdfium.so"));
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let push = |v: &mut Vec<String>, p: std::path::PathBuf| {
                v.push(p.to_string_lossy().into_owned());
            };

            #[cfg(target_os = "macos")]
            {
                // Tauri .app bundle layout:
                //   Contents/MacOS/<binary>
                //   Contents/Frameworks/libpdfium.dylib   ← preferred (macOS config uses bundle.macOS.frameworks)
                //   Contents/Resources/libpdfium.dylib    ← fallback
                //   Contents/Resources/pdfium/libpdfium.dylib  ← if array-form resources ever used on macOS
                push(&mut v, exe_dir.join("../Frameworks/libpdfium.dylib"));
                push(&mut v, exe_dir.join("../Resources/pdfium/libpdfium.dylib"));
                push(&mut v, exe_dir.join("../Resources/libpdfium.dylib"));
                push(&mut v, exe_dir.join("libpdfium.dylib"));
            }

            #[cfg(target_os = "windows")]
            {
                // bblanchon/pdfium-binaries ships the Windows DLL as
                // `pdfium.dll` (no `lib` prefix). Probe flat and
                // `pdfium/` subdir forms at both exe root and the
                // classic Tauri `resources/` sibling — covers every
                // layout variant we've observed across NSIS / MSI /
                // portable builds.
                push(&mut v, exe_dir.join("pdfium.dll"));
                push(&mut v, exe_dir.join("pdfium").join("pdfium.dll"));
                push(&mut v, exe_dir.join("libpdfium.dll"));
                push(&mut v, exe_dir.join("resources").join("pdfium.dll"));
                push(
                    &mut v,
                    exe_dir.join("resources").join("pdfium").join("pdfium.dll"),
                );
            }

            #[cfg(target_os = "linux")]
            {
                push(&mut v, exe_dir.join("libpdfium.so"));
                push(&mut v, exe_dir.join("pdfium").join("libpdfium.so"));
                push(&mut v, exe_dir.join("resources").join("libpdfium.so"));
                push(
                    &mut v,
                    exe_dir
                        .join("resources")
                        .join("pdfium")
                        .join("libpdfium.so"),
                );
                push(&mut v, exe_dir.join("../lib/libpdfium.so"));
            }
        }
    }

    v
}

pub(crate) fn pdfium() -> Result<&'static pdfium_render::prelude::Pdfium, String> {
    PDFIUM
        .get_or_init(|| {
            use pdfium_render::prelude::*;
            let candidates = pdfium_candidate_paths();
            for path in &candidates {
                if let Ok(bindings) = Pdfium::bind_to_library(path) {
                    log::info!("[pdfium] loaded dynamic library from {path}");
                    return Ok(Pdfium::new(bindings));
                }
            }
            // Last resort: let the OS dynamic loader find it.
            Pdfium::bind_to_system_library()
                .map(Pdfium::new)
                .map_err(|e| {
                    format!(
                        "Failed to locate Pdfium library. Tried: {} — and the system search path. Last error: {e}",
                        if candidates.is_empty() {
                            "(no candidates)".to_string()
                        } else {
                            candidates.join(", ")
                        }
                    )
                })
        })
        .as_ref()
        .map_err(|e| e.clone())
}

/// Extract a PDF as markdown — text + per-page image references
/// when the file lives under a project's `raw/sources/` (the
/// layout the import pipeline produces). Falls back to text-only
/// when the PDF is opened from anywhere else.
///
/// Layout heuristic: a PDF at `<project>/raw/sources/<name>.pdf`
/// implies project root = `<project>` and image dest =
/// `<project>/QM/media/<name>/`. We use absolute filesystem paths
/// in the emitted `![](url)` references so the markdown previews
/// (raw-source view AND wiki-summary view) both render via
/// `convertFileSrc` without anyone having to know which directory
/// they're rendering from.
///
/// Lock: delegates to `extract_pdf_markdown`, which acquires the
/// pdfium lock internally. We must NOT take it here too —
/// `std::sync::Mutex` is non-reentrant.
pub(crate) fn extract_pdf_text(path: &str) -> Result<String, String> {
    use crate::commands::extract_images::{extract_pdf_markdown, ExtractOptions};

    let p = Path::new(path);
    let parent = p.parent();
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    // The path-component check uses `ends_with` on `Path` which
    // matches the LAST component (not a string-suffix check), so
    // `/foo/raw/sources/bar.pdf` correctly identifies as under
    // `raw/sources/` while `/foo/braw/source-thing/bar.pdf` does
    // not.
    let parent_is_sources = parent.map(|d| d.ends_with("sources")).unwrap_or(false);
    let raw_dir = parent.and_then(|d| d.parent());
    let raw_is_raw = raw_dir.map(|d| d.ends_with("raw")).unwrap_or(false);
    let project_root = if parent_is_sources && raw_is_raw {
        raw_dir.and_then(|d| d.parent())
    } else {
        None
    };

    if let Some(root) = project_root {
        if !stem.is_empty() {
            let media_dir = root.join(KNOWLEDGE_DIR).join("media").join(&stem);
            // Forward-slash absolute path so we don't ship `\` into
            // markdown that the JS-side resolver would then have to
            // re-normalize. The resolver does handle backslashes,
            // but emitting clean URLs in the first place avoids
            // surprises in cache files we save to disk.
            let url_prefix = media_dir.to_string_lossy().replace('\\', "/");
            return extract_pdf_markdown(
                path,
                Some(&media_dir),
                &url_prefix,
                &ExtractOptions::default(),
            );
        }
    }

    // PDFs not under <project>/raw/sources/ — text-only fallback.
    // Skip the image side of the extraction entirely (no media
    // destination → extract_pdf_markdown only writes text + page
    // headers, no pdfium image-object enumeration).
    extract_pdf_markdown(path, None, "", &ExtractOptions::default())
}

/// 纯 Rust PDF 1.4 兜底解压单流最大字节上限（32 MiB，防止畸形 FlateDecode 炸弹导致 OOM）。
const MAX_PURE_PDF_STREAM_BYTES: u64 = 32 * 1024 * 1024;

/// 纯 Rust 轻量 PDF 1.4 文本流与栅格 `/Image` 对象提取结果（ADR-005 DEC-R4 洁净室回流）。
pub(crate) struct PurePdfPage {
    pub(crate) text: String,
    pub(crate) images: Vec<(u32, u32, Vec<u8>)>,
}

/// 无 PDFium 动态库时的纯 Rust PDF 1.4 降级提取入口：输出格式与 `extract_pdf_markdown` 对齐，
/// 保持 `fs_scope` 读写校验与 `save_one_image` 符号链接/遍历防线不降级。
pub(crate) fn extract_pdf_markdown_pure_rust(
    path: &str,
    media_dest_dir: Option<&Path>,
    media_url_prefix: &str,
    options: &crate::commands::extract_images::ExtractOptions,
) -> Result<String, String> {
    crate::fs_scope::assert_path(Path::new(path), crate::fs_scope::Access::Read)?;
    if let Some(dest_dir) = media_dest_dir {
        crate::fs_scope::assert_path(dest_dir, crate::fs_scope::Access::Write)?;
    }

    let pages = parse_pure_rust_pdf_pages(path)?;
    let prefix = media_url_prefix.trim_end_matches('/');
    let mut out = String::new();
    let mut idx: u32 = 0;
    let mut total_saved: usize = 0;

    for (page_idx, page) in pages.into_iter().enumerate() {
        let page_num = page_idx + 1;
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&format!("## Page {page_num}\n\n"));
        out.push_str(&page.text);
        out.push('\n');

        let Some(dest_dir) = media_dest_dir else {
            continue;
        };
        if total_saved >= options.max_images {
            continue;
        }

        let mut page_image_md: Vec<String> = Vec::new();
        for (width, height, rgb) in page.images {
            if width < options.min_width || height < options.min_height {
                continue;
            }
            let Some(rgb_img) = image::RgbImage::from_raw(width, height, rgb) else {
                continue;
            };
            let dyn_img = image::DynamicImage::ImageRgb8(rgb_img);
            let mut png_bytes: Vec<u8> = Vec::new();
            if let Err(e) = dyn_img.write_to(
                &mut std::io::Cursor::new(&mut png_bytes),
                image::ImageFormat::Png,
            ) {
                log::warn!(
                    "[extract_pdf_markdown_pure_rust] page {page_num} PNG encode failed: {e}"
                );
                continue;
            }
            idx += 1;
            let file_name = format!("img-{idx}.png");
            if let Err(e) = crate::commands::extract_images::save_one_image(
                &png_bytes, dest_dir, dest_dir, &file_name,
            ) {
                log::warn!("[extract_pdf_markdown_pure_rust] page {page_num} save failed: {e}");
                continue;
            }
            total_saved += 1;
            page_image_md.push(format!("![]({prefix}/{file_name})"));
            if total_saved >= options.max_images {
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
    }

    Ok(out)
}

pub(crate) fn parse_pure_rust_pdf_pages(path: &str) -> Result<Vec<PurePdfPage>, String> {
    let raw =
        std::fs::read(path).map_err(|e| format!("PDF_READ_ERROR: failed to read '{path}': {e}"))?;
    if !raw.starts_with(b"%PDF-") {
        return Err(format!("PDF_INVALID: '{path}' does not start with %PDF-"));
    }
    if find_subslice(&raw, b"/Encrypt").is_some() {
        return Err("PDF_ENCRYPTED: password-protected PDF is not supported".to_string());
    }

    let objects = parse_pdf_objects(&raw);
    let mut pages: Vec<PurePdfPage> = Vec::new();
    let mut orphan_images: Vec<(u32, u32, Vec<u8>)> = Vec::new();

    for (_id, body) in &objects {
        if find_subslice(body, b"/Subtype /Image").is_some()
            || find_subslice(body, b"/Subtype/Image").is_some()
        {
            if let Some(img) = extract_pdf_image_object(body) {
                if let Some(last_page) = pages.last_mut() {
                    last_page.images.push(img);
                } else {
                    orphan_images.push(img);
                }
            }
            continue;
        }

        if let Some(stream) = extract_pdf_stream_bytes(body) {
            let text = extract_pdf_content_stream_text(&stream);
            if !text.trim().is_empty() {
                pages.push(PurePdfPage {
                    text,
                    images: Vec::new(),
                });
            }
        }
    }

    if pages.is_empty() {
        pages.push(PurePdfPage {
            text: String::new(),
            images: orphan_images,
        });
    } else if !orphan_images.is_empty() {
        pages[0].images.splice(0..0, orphan_images);
    }

    Ok(pages)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_pdf_objects(raw: &[u8]) -> Vec<(u32, Vec<u8>)> {
    let mut result = Vec::new();
    let mut pos = 0usize;
    while pos < raw.len() {
        let Some(rel_obj) = find_subslice(&raw[pos..], b" obj") else {
            break;
        };
        let obj_marker = pos + rel_obj;
        let line_start = raw[..obj_marker]
            .iter()
            .rposition(|&b| b == b'\n' || b == b'\r')
            .map(|p| p + 1)
            .unwrap_or(0);
        let header = String::from_utf8_lossy(&raw[line_start..obj_marker]);
        let mut parts = header.split_whitespace();
        let obj_num = parts
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        let gen_ok = parts.next().and_then(|s| s.parse::<u32>().ok()).is_some();

        let body_start = obj_marker + 4;
        let Some(rel_end) = find_subslice(&raw[body_start..], b"endobj") else {
            break;
        };
        let body_end = body_start + rel_end;
        if gen_ok && obj_num > 0 {
            result.push((obj_num, raw[body_start..body_end].to_vec()));
        }
        pos = body_end + 6;
    }
    result
}

fn extract_pdf_stream_bytes(obj_body: &[u8]) -> Option<Vec<u8>> {
    let s_idx = find_subslice(obj_body, b"stream")?;
    let mut data_start = s_idx + 6;
    if obj_body.get(data_start) == Some(&b'\r') && obj_body.get(data_start + 1) == Some(&b'\n') {
        data_start += 2;
    } else if obj_body.get(data_start) == Some(&b'\n') || obj_body.get(data_start) == Some(&b'\r') {
        data_start += 1;
    }
    let e_rel = find_subslice(&obj_body[data_start..], b"endstream")?;
    let mut data_end = data_start + e_rel;
    while data_end > data_start
        && (obj_body[data_end - 1] == b'\n' || obj_body[data_end - 1] == b'\r')
    {
        data_end -= 1;
    }
    let slice = &obj_body[data_start..data_end];
    let dict = &obj_body[..s_idx];

    if find_subslice(dict, b"/FlateDecode").is_some() {
        let mut decoder = ZlibDecoder::new(slice).take(MAX_PURE_PDF_STREAM_BYTES + 1);
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_ok() && (out.len() as u64) <= MAX_PURE_PDF_STREAM_BYTES
        {
            return Some(out);
        }
        return None;
    }
    if (slice.len() as u64) > MAX_PURE_PDF_STREAM_BYTES {
        return None;
    }
    Some(slice.to_vec())
}

fn parse_pdf_dict_u32(dict: &[u8], key: &[u8]) -> Option<u32> {
    let idx = find_subslice(dict, key)?;
    let rest = &dict[idx + key.len()..];
    let text = String::from_utf8_lossy(rest);
    let num_str: String = text
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    num_str.parse::<u32>().ok()
}

fn extract_pdf_image_object(obj_body: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let s_idx = find_subslice(obj_body, b"stream")?;
    let dict = &obj_body[..s_idx];
    let width = parse_pdf_dict_u32(dict, b"/Width")?;
    let height = parse_pdf_dict_u32(dict, b"/Height")?;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return None;
    }
    let data = extract_pdf_stream_bytes(obj_body)?;
    let pixel_count = (width as usize).checked_mul(height as usize)?;
    let expected_rgb = pixel_count.checked_mul(3)?;
    if data.len() >= expected_rgb {
        Some((width, height, data[..expected_rgb].to_vec()))
    } else if data.len() >= pixel_count {
        let mut rgb = Vec::with_capacity(expected_rgb);
        for &g in &data[..pixel_count] {
            rgb.push(g);
            rgb.push(g);
            rgb.push(g);
        }
        Some((width, height, rgb))
    } else {
        None
    }
}

fn extract_pdf_content_stream_text(stream: &[u8]) -> String {
    let s = String::from_utf8_lossy(stream);
    if !s.contains("BT") && !s.contains("Tj") && !s.contains("TJ") {
        return String::new();
    }
    let mut out = String::new();
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            i += 1;
            let mut depth = 1usize;
            let mut segment = String::new();
            while i < bytes.len() && depth > 0 {
                let b = bytes[i];
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 1;
                    match bytes[i] {
                        b'n' => segment.push('\n'),
                        b'r' => segment.push('\r'),
                        b't' => segment.push('\t'),
                        other => segment.push(other as char),
                    }
                    i += 1;
                    continue;
                }
                if b == b'(' {
                    depth += 1;
                    segment.push('(');
                } else if b == b')' {
                    depth -= 1;
                    if depth > 0 {
                        segment.push(')');
                    }
                } else {
                    segment.push(b as char);
                }
                i += 1;
            }
            if !segment.is_empty() {
                if !out.is_empty() && !out.ends_with('\n') && !out.ends_with(' ') {
                    out.push(' ');
                }
                out.push_str(&segment);
            }
        } else {
            i += 1;
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod pure_rust_pdf_tests {
    use super::*;
    use crate::commands::extract_images::ExtractOptions;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-pure-pdf-{tag}-{}-{}",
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

    fn build_synthetic_pdf(plain_text: &str, flate_text: &str, imgs: &[(u32, u32)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");

        // Obj 1: plain text content stream
        let content1 = format!("BT /F1 12 Tf 72 720 Td ({plain_text}) Tj ET");
        out.extend_from_slice(
            format!(
                "1 0 obj\n<< /Length {} >>\nstream\n{content1}\nendstream\nendobj\n",
                content1.len()
            )
            .as_bytes(),
        );

        // Obj 2+: image XObjects bound to Page 1
        let mut next_id = 2u32;
        for &(w, h) in imgs {
            let mut rgb = vec![0u8; (w as usize) * (h as usize) * 3];
            for (idx, b) in rgb.iter_mut().enumerate() {
                *b = ((idx * 13 + w as usize) % 251) as u8;
            }
            out.extend_from_slice(
                format!(
                    "{next_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {} >>\nstream\n",
                    rgb.len()
                )
                .as_bytes(),
            );
            out.extend_from_slice(&rgb);
            out.extend_from_slice(b"\nendstream\nendobj\n");
            next_id += 1;
        }

        // Next obj: FlateDecode compressed Page 2 stream
        let content2 = format!("BT /F1 12 Tf 72 720 Td ({flate_text}) Tj ET");
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(content2.as_bytes()).expect("compress stream");
        let compressed = enc.finish().expect("finish zlib");
        out.extend_from_slice(
            format!(
                "{next_id} 0 obj\n<< /Filter /FlateDecode /Length {} >>\nstream\n",
                compressed.len()
            )
            .as_bytes(),
        );
        out.extend_from_slice(&compressed);
        out.extend_from_slice(b"\nendstream\nendobj\n%%EOF\n");
        out
    }

    #[test]
    fn pure_rust_fallback_extracts_plain_flate_text_and_filtered_images() {
        let tmp = TempDirGuard::new("ok");
        let pdf_path = tmp.path.join("sample.pdf");
        let media_dir = tmp.path.join("media");
        let pdf_bytes = build_synthetic_pdf(
            "Chapter One Opening",
            "Compressed Page Two",
            &[(20, 20), (120, 120)],
        );
        std::fs::write(&pdf_path, &pdf_bytes).expect("write pdf");

        let prefix = media_dir.to_string_lossy().replace('\\', "/");
        let md = extract_pdf_markdown_pure_rust(
            pdf_path.to_str().expect("utf8 path"),
            Some(&media_dir),
            &prefix,
            &ExtractOptions::default(),
        )
        .expect("pure-rust fallback must succeed");

        assert!(md.contains("## Page 1"), "got: {md}");
        assert!(md.contains("Chapter One Opening"), "got: {md}");
        assert!(md.contains("## Page 2"), "got: {md}");
        assert!(md.contains("Compressed Page Two"), "got: {md}");
        // 20x20 小图应被 min_width/min_height=100 过滤，仅 120x120 落盘为 img-1.png
        assert!(
            md.contains("/img-1.png)"),
            "expected img-1.png link, got: {md}"
        );
        assert!(
            !md.contains("/img-2.png)"),
            "small image must be filtered: {md}"
        );
        assert!(media_dir.join("img-1.png").is_file());
    }

    #[test]
    fn pure_rust_fallback_rejects_invalid_encrypted_and_missing_pdfs() {
        let tmp = TempDirGuard::new("err");
        let missing = tmp.path.join("missing.pdf");
        let missing_err = extract_pdf_markdown_pure_rust(
            missing.to_str().expect("utf8"),
            None,
            "",
            &ExtractOptions::default(),
        )
        .expect_err("missing file must error");
        assert!(missing_err.contains("PDF_READ_ERROR"), "got: {missing_err}");

        let bad_pdf = tmp.path.join("not-a-pdf.pdf");
        std::fs::write(&bad_pdf, b"plain text not pdf").expect("write");
        let bad_err = extract_pdf_markdown_pure_rust(
            bad_pdf.to_str().expect("utf8"),
            None,
            "",
            &ExtractOptions::default(),
        )
        .expect_err("invalid header must error");
        assert!(bad_err.contains("PDF_INVALID"), "got: {bad_err}");

        let enc_pdf = tmp.path.join("encrypted.pdf");
        std::fs::write(&enc_pdf, b"%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n")
            .expect("write");
        let enc_err = extract_pdf_markdown_pure_rust(
            enc_pdf.to_str().expect("utf8"),
            None,
            "",
            &ExtractOptions::default(),
        )
        .expect_err("encrypted pdf must error");
        assert!(enc_err.contains("PDF_ENCRYPTED"), "got: {enc_err}");
    }
}
