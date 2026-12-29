// SPDX-License-Identifier: GPL-3.0-only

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
use crate::err_ctx::{lock_recover, ResultCtxExt};

/// Global PDFium instance — the library prefers a single binding shared
/// across threads over repeatedly binding/unbinding.
static PDFIUM: std::sync::OnceLock<Result<pdfium_render::prelude::Pdfium, String>> =
    std::sync::OnceLock::new();

/// W1-7（方案 A）：进程级只读 raw bindings（永不 Drop、不二次 FPDF_InitLibrary），
/// 供持有 `lock_pdfium()` 锁时调用 `FPDFText_HasUnicodeMapError` 检测断码页。
static PDFIUM_RAW_BINDINGS: std::sync::OnceLock<
    Option<Box<dyn pdfium_render::prelude::PdfiumLibraryBindings>>,
> = std::sync::OnceLock::new();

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
    lock_recover(&PDFIUM_LOCK)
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
#[cfg(test)]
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

    // #200.5: 仅在开发/测试构建中探测编译机 CARGO_MANIFEST_DIR 源码树内的 pdfium，
    // 发布构建绝不优先加载编译机路径（防止侧载与掩盖打包漏文件）。
    #[cfg(any(debug_assertions, test))]
    {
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

fn bind_pdfium_with_loader<T>(
    candidates: &[String],
    bind: &mut dyn FnMut(Option<&str>) -> Result<T, String>,
) -> Result<T, String> {
    for path in candidates {
        if let Ok(instance) = bind(Some(path)) {
            log::info!("[pdfium] loaded dynamic library from {path}");
            return Ok(instance);
        }
    }
    // Last resort: let the OS dynamic loader find it.
    bind(None).map_err(|e| {
        format!(
            "Failed to locate Pdfium library. Tried: {} — and the system search path. Last error: {e}",
            if candidates.is_empty() {
                "(no candidates)".to_string()
            } else {
                candidates.join(", ")
            }
        )
    })
}

#[cfg(test)]
fn bind_pdfium_with_fallback<T>(
    candidates: &[String],
    bind_path: &mut dyn FnMut(&str) -> Result<T, String>,
    bind_system: &mut dyn FnMut() -> Result<T, String>,
) -> Result<T, String> {
    bind_pdfium_with_loader(candidates, &mut |opt| match opt {
        Some(path) => bind_path(path),
        None => bind_system(),
    })
}

fn bind_pdfium_option(path: Option<&str>) -> Result<pdfium_render::prelude::Pdfium, String> {
    use pdfium_render::prelude::*;
    // 必须在 Pdfium::new(primary) 写入全局 BINDINGS 之前绑定只读 raw bindings，
    // 否则 pdfium-render 0.9 会返回 PdfiumLibraryBindingsAlreadyInitialized；
    // raw 永不调用 Pdfium::new 也永不 Drop（由进程级 static 持有）。
    let (primary, raw) = match path {
        Some(p) => (
            Pdfium::bind_to_library(p).ctx_str()?,
            Pdfium::bind_to_library(p).ok(),
        ),
        None => (
            Pdfium::bind_to_system_library().ctx_str()?,
            Pdfium::bind_to_system_library().ok(),
        ),
    };
    let instance = Pdfium::new(primary);
    let _ = PDFIUM_RAW_BINDINGS.set(raw);
    Ok(instance)
}

pub(crate) fn pdfium() -> Result<&'static pdfium_render::prelude::Pdfium, String> {
    PDFIUM
        .get_or_init(|| {
            let candidates = pdfium_candidate_paths();
            bind_pdfium_with_loader(&candidates, &mut bind_pdfium_option)
        })
        .as_ref()
        .map_err(Clone::clone)
}

struct RawDocGuard<'a> {
    bindings: &'a dyn pdfium_render::prelude::PdfiumLibraryBindings,
    doc: pdfium_render::prelude::FPDF_DOCUMENT,
}

impl Drop for RawDocGuard<'_> {
    fn drop(&mut self) {
        unsafe {
            self.bindings.FPDF_CloseDocument(self.doc);
        }
    }
}

struct RawPageGuard<'a> {
    bindings: &'a dyn pdfium_render::prelude::PdfiumLibraryBindings,
    page: pdfium_render::prelude::FPDF_PAGE,
}

impl Drop for RawPageGuard<'_> {
    fn drop(&mut self) {
        unsafe {
            self.bindings.FPDF_ClosePage(self.page);
        }
    }
}

struct RawTextPageGuard<'a> {
    bindings: &'a dyn pdfium_render::prelude::PdfiumLibraryBindings,
    text_page: pdfium_render::prelude::FPDF_TEXTPAGE,
}

impl Drop for RawTextPageGuard<'_> {
    fn drop(&mut self) {
        unsafe {
            self.bindings.FPDFText_ClosePage(self.text_page);
        }
    }
}

/// W1-7（方案 A）：在已持有 `lock_pdfium()` 互斥锁的前提下，对每页调用 raw
/// `FPDFText_HasUnicodeMapError` 统计 `(broken_chars, total_chars)`。
/// 当 Windows 非 ASCII 路径导致 `FPDF_LoadDocument` 返回 NULL 时，安全回退为内存加载（上限 128 MiB）。
pub(crate) fn probe_pdf_unicode_map_errors(
    path: &str,
    expected_pages: usize,
) -> Option<Vec<(usize, usize)>> {
    const MAX_MEM_FALLBACK_BYTES: u64 = 128 * 1024 * 1024;
    if expected_pages == 0 {
        return Some(Vec::new());
    }
    let bindings = PDFIUM_RAW_BINDINGS.get()?.as_deref()?;
    let mut mem_buf: Option<Vec<u8>> = None;
    let mut raw_doc = unsafe { bindings.FPDF_LoadDocument(path, None) };
    if raw_doc.is_null() {
        // #137.4f: 单次打开文件并复用同一句柄检查大小与读取，避免重复路径 stat + 多次整文件读取。
        let mut file = std::fs::File::open(path).ok()?;
        let len = file.metadata().ok()?.len();
        if len > 0 && len <= MAX_MEM_FALLBACK_BYTES {
            let mut bytes = Vec::with_capacity(len as usize);
            file.read_to_end(&mut bytes).ok()?;
            raw_doc = unsafe { bindings.FPDF_LoadMemDocument(&bytes, None) };
            mem_buf = Some(bytes);
        }
    }
    if raw_doc.is_null() {
        return None;
    }
    let _keep_mem_buf_alive_past_doc = mem_buf;
    let doc_guard = RawDocGuard {
        bindings,
        doc: raw_doc,
    };

    let mut per_page = Vec::with_capacity(expected_pages);
    for page_idx in 0..expected_pages {
        let raw_page = unsafe { bindings.FPDF_LoadPage(doc_guard.doc, page_idx as i32) };
        if raw_page.is_null() {
            per_page.push((0, 0));
            continue;
        }
        let page_guard = RawPageGuard {
            bindings,
            page: raw_page,
        };
        let raw_text_page = unsafe { bindings.FPDFText_LoadPage(page_guard.page) };
        if raw_text_page.is_null() {
            per_page.push((0, 0));
            continue;
        }
        let text_guard = RawTextPageGuard {
            bindings,
            text_page: raw_text_page,
        };
        let char_count = unsafe { bindings.FPDFText_CountChars(text_guard.text_page) };
        if char_count <= 0 {
            per_page.push((0, 0));
            continue;
        }
        let mut broken = 0usize;
        for idx in 0..char_count {
            let status = unsafe { bindings.FPDFText_HasUnicodeMapError(text_guard.text_page, idx) };
            if status == 1 {
                broken += 1;
            }
        }
        per_page.push((broken, char_count as usize));
    }
    Some(per_page)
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
/// 纯 Rust PDF 1.4 整份文件最大读取字节上限（128 MiB，与 PDFium 内存加载上限一致）。
const MAX_PURE_PDF_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// 纯 Rust PDF 1.4 整份文档累计解压/读取流字节预算上限（64 MiB，防止多流累加 OOM）。
const MAX_PURE_PDF_TOTAL_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

/// 纯 Rust 轻量 PDF 1.4 文本流与栅格 `/Image` 对象提取结果（ADR-005 DEC-R4 洁净室回流）。
#[derive(Debug)]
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
    Ok(render_pure_pdf_pages_markdown(
        pages,
        media_dest_dir,
        media_url_prefix,
        options,
    ))
}

fn render_pure_pdf_pages_markdown(
    pages: Vec<PurePdfPage>,
    media_dest_dir: Option<&Path>,
    media_url_prefix: &str,
    options: &crate::commands::extract_images::ExtractOptions,
) -> String {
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

    out
}

pub(crate) fn parse_pure_rust_pdf_pages(path: &str) -> Result<Vec<PurePdfPage>, String> {
    parse_pure_rust_pdf_pages_with_limits(
        path,
        MAX_PURE_PDF_FILE_BYTES,
        MAX_PURE_PDF_TOTAL_DECOMPRESSED_BYTES,
    )
}

pub(crate) fn parse_pure_rust_pdf_pages_with_limits(
    path: &str,
    max_file_bytes: u64,
    max_total_stream_bytes: u64,
) -> Result<Vec<PurePdfPage>, String> {
    let meta = std::fs::metadata(path).ctx_quoted("PDF_READ_ERROR: failed to read", path)?;
    if meta.len() > max_file_bytes {
        return Err(format!(
            "PDF_TOO_LARGE: '{}' is {} bytes, exceeds {} byte safety limit",
            path,
            meta.len(),
            max_file_bytes
        ));
    }
    let raw = std::fs::read(path).ctx_quoted("PDF_READ_ERROR: failed to read", path)?;
    if !raw.starts_with(b"%PDF-") {
        return Err(format!("PDF_INVALID: '{path}' does not start with %PDF-"));
    }
    if has_pdf_encrypt_dictionary_key(&raw) {
        return Err("PDF_ENCRYPTED: password-protected PDF is not supported".to_string());
    }

    let objects = parse_pdf_objects(&raw);
    let mut cmap_budget = max_total_stream_bytes;
    let cmap_registry =
        crate::commands::fs_pdf_cmap::PdfFontCMapRegistry::from_pdf_objects(&objects, |body| {
            if find_subslice(body, b"/Subtype /Image").is_some()
                || find_subslice(body, b"/Subtype/Image").is_some()
            {
                return None;
            }
            extract_pdf_stream_bytes_with_budget(body, &mut cmap_budget)
        });
    let mut remaining_budget = max_total_stream_bytes;
    let mut pages: Vec<PurePdfPage> = Vec::new();
    let mut orphan_images: Vec<(u32, u32, Vec<u8>)> = Vec::new();

    for (_id, body) in &objects {
        if find_subslice(body, b"/Subtype /Image").is_some()
            || find_subslice(body, b"/Subtype/Image").is_some()
        {
            if let Some(img) = extract_pdf_image_object_with_budget(body, &mut remaining_budget) {
                if let Some(last_page) = pages.last_mut() {
                    last_page.images.push(img);
                } else {
                    orphan_images.push(img);
                }
            }
            continue;
        }

        if let Some(stream) = extract_pdf_stream_bytes_with_budget(body, &mut remaining_budget) {
            let text = crate::commands::fs_pdf_cmap::extract_pdf_content_stream_text_with_cmaps(
                &stream,
                &cmap_registry,
            );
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

/// #137.4f: 仅在非 `stream ... endstream` 区间内按词边界检测 `/Encrypt` 字典键，避免正文/压缩流误报。
fn has_pdf_encrypt_dictionary_key(raw: &[u8]) -> bool {
    let mut pos = 0usize;
    while pos < raw.len() {
        let seg_end = find_subslice(&raw[pos..], b"stream")
            .map(|rel| pos + rel)
            .unwrap_or(raw.len());
        let region = &raw[pos..seg_end];
        let mut scan = 0usize;
        while let Some(rel) = find_subslice(&region[scan..], b"/Encrypt") {
            let after = scan + rel + b"/Encrypt".len();
            let boundary_ok = match region.get(after) {
                None => true,
                Some(&b) => matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'<' | b'/' | b'[' | b'>'),
            };
            if boundary_ok {
                return true;
            }
            scan = after;
        }
        if seg_end >= raw.len() {
            break;
        }
        let after_stream = seg_end + 6;
        pos = find_subslice(&raw[after_stream..], b"endstream")
            .map(|rel| after_stream + rel + 9)
            .unwrap_or(raw.len());
    }
    false
}

fn find_pdf_object_end(raw: &[u8], body_start: usize) -> Option<usize> {
    // #137.4f: 扫描 `endobj` 时先越过 `stream ... endstream`（优先遵循 `/Length N`），避免二进制流内字节串误截断。
    let mut search_from = body_start;
    if let Some(rel_stream) = find_subslice(&raw[body_start..], b"stream") {
        let rel_endobj_before = find_subslice(&raw[body_start..body_start + rel_stream], b"endobj");
        if let Some(rel) = rel_endobj_before {
            return Some(body_start + rel);
        }
        let dict = &raw[body_start..body_start + rel_stream];
        let mut data_start = body_start + rel_stream + 6;
        if raw.get(data_start) == Some(&b'\r') && raw.get(data_start + 1) == Some(&b'\n') {
            data_start += 2;
        } else if raw.get(data_start) == Some(&b'\n') || raw.get(data_start) == Some(&b'\r') {
            data_start += 1;
        }
        let hint_start = parse_pdf_dict_u32(dict, b"/Length")
            .map(|len| data_start.saturating_add(len as usize).min(raw.len()))
            .filter(|&off| {
                let tail = &raw[off..];
                let skipped = tail
                    .iter()
                    .take_while(|&&b| b == b'\r' || b == b'\n' || b == b' ')
                    .count();
                tail[skipped..].starts_with(b"endstream")
            })
            .unwrap_or(data_start);
        if let Some(rel_es) = find_subslice(&raw[hint_start..], b"endstream") {
            search_from = hint_start + rel_es + 9;
        }
    }
    find_subslice(&raw[search_from..], b"endobj").map(|rel| search_from + rel)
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
        let gen_ok = parts.next().and_then(|s| s.parse::<u32>().ok()).is_some()
            && parts.next().is_none();

        let body_start = obj_marker + 4;
        if !(gen_ok && obj_num > 0) {
            pos = body_start;
            continue;
        }
        let Some(body_end) = find_pdf_object_end(raw, body_start) else {
            break;
        };
        result.push((obj_num, raw[body_start..body_end].to_vec()));
        pos = body_end + 6;
    }
    result
}

fn extract_pdf_stream_bytes_with_budget(
    obj_body: &[u8],
    remaining_budget: &mut u64,
) -> Option<Vec<u8>> {
    if *remaining_budget == 0 {
        return None;
    }
    let cap = (*remaining_budget).min(MAX_PURE_PDF_STREAM_BYTES);
    let bytes = extract_pdf_stream_bytes_with_limit(obj_body, cap)?;
    *remaining_budget = remaining_budget.saturating_sub(bytes.len() as u64);
    Some(bytes)
}

#[cfg(test)]
fn extract_pdf_stream_bytes(obj_body: &[u8]) -> Option<Vec<u8>> {
    extract_pdf_stream_bytes_with_limit(obj_body, MAX_PURE_PDF_STREAM_BYTES)
}

fn extract_pdf_stream_bytes_with_limit(obj_body: &[u8], max_bytes: u64) -> Option<Vec<u8>> {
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
        let mut decoder = ZlibDecoder::new(slice).take(max_bytes.saturating_add(1));
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_ok() && (out.len() as u64) <= max_bytes {
            return Some(out);
        }
        return None;
    }
    if (slice.len() as u64) > max_bytes {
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

#[cfg(test)]
fn extract_pdf_image_object(body: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut budget = MAX_PURE_PDF_TOTAL_DECOMPRESSED_BYTES;
    extract_pdf_image_object_with_budget(body, &mut budget)
}

fn extract_pdf_image_object_with_budget(
    obj_body: &[u8],
    remaining_budget: &mut u64,
) -> Option<(u32, u32, Vec<u8>)> {
    let s_idx = find_subslice(obj_body, b"stream")?;
    let dict = &obj_body[..s_idx];
    let width = parse_pdf_dict_u32(dict, b"/Width")?;
    let height = parse_pdf_dict_u32(dict, b"/Height")?;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return None;
    }
    let data = extract_pdf_stream_bytes_with_budget(obj_body, remaining_budget)?;
    // #137.4f: 正确解码 `/DCTDecode` JPEG 流而非按裸 RGB 字节切片毁图。
    if find_subslice(dict, b"/DCTDecode").is_some() {
        let decoded =
            image::load_from_memory_with_format(&data, image::ImageFormat::Jpeg).ok()?;
        let rgb = decoded.to_rgb8();
        let (w, h) = rgb.dimensions();
        if w == 0 || h == 0 || w > 16384 || h > 16384 {
            return None;
        }
        return Some((w, h, rgb.into_raw()));
    }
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

#[cfg(test)]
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
#[path = "fs_pdf_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "fs_pdf_w3c5_tests.rs"]
mod w3c5_tests;
