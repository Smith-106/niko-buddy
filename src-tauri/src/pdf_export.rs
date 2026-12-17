//! PDF 导出（F-008）：**只读投影** + 数据区路径硬拦 + CJK 字体嵌入。
//!
//! 三条不变量：
//! 1. 导出目标 MUST 落在数据区之外（`.novel/`、`QM/`、`.niko-buddy/`、`backups/` 一律拒绝）——
//!    导出产物是可再生的读物，绝不允许写回正文、记忆或投影目录；
//! 2. 中文必须**内嵌字体**（优先 TrueType `NotoSerifCJKsc-Regular.ttf` 以启用真字体子集化，向下兼容 `NotoSerifCJKsc-Regular.otf`），不依赖读者机器上的字体；
//! 3. 行距固定 1.5 倍，页面尺寸 A4，正文来自调用方传入的只读文本切片。
//!
//! pdfium 只用于**生成与渲染校验**，绑定生命周期复用既有全局单例
//! （`commands::fs::pdfium()` / `lock_pdfium()`），不新建第二套绑定。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// 内嵌中文字体文件名（本仓库自带 CFF OpenType 资产）。
pub const CJK_FONT_FILE: &str = "NotoSerifCJKsc-Regular.otf";
/// 可选 TrueType 字体资产文件名（存在时优先选用以启用真字体子集化，缩小 PDF 体积）。
pub const CJK_FONT_TTF_FILE: &str = "NotoSerifCJKsc-Regular.ttf";
/// 字体资产相对项目根的位置。
pub const FONT_ASSET_DIR: &str = "src-tauri/assets/fonts";
/// 正文行距倍数（硬约定，不随调用方变化）。
pub const LINE_HEIGHT_RATIO: f32 = 1.5;
/// 默认字号（pt）。
pub const DEFAULT_FONT_SIZE_PT: f32 = 11.0;
/// 页边距（pt）。
pub const PAGE_MARGIN_PT: f32 = 56.0;
/// 数据区目录名（一律不可作为导出目标；保留旧公开常量兼容外部引用）。
pub const DATA_SECTIONS: [&str; 4] = [".novel", "QM", ".niko-buddy", "backups"];
/// 完整导出禁止数据区路径段（小写归一后匹配，用于校验落在 `project_root` 内部的路径）。
const FORBIDDEN_EXPORT_SEGMENTS: [&str; 8] = [
    ".novel",
    "qm",
    "wiki",
    ".niko-buddy",
    "canon",
    "backups",
    ".qm-drafts",
    ".git",
];
/// 强特征数据区目录段：即使独立导出（无 `project_root`）也一律禁止。
const STRONG_DATA_SEGMENTS: [&str; 4] = [".novel", ".niko-buddy", ".qm-drafts", ".git"];
/// 项目通用词数据区目录段：仅当其直接父目录存在 `.novel` 目录或 `.novel/status.json`（真实项目根）时拦截，
/// 避免误杀项目外用户目录（如 `D:\Backups\book.docx`、`D:\wiki\book.epub`）。
const PROJECT_DATA_SEGMENTS: [&str; 4] = ["qm", "wiki", "canon", "backups"];
/// A4 高度（pt），用于换页判断。
pub const A4_HEIGHT_PT: f32 = 841.89;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PdfExportError {
    /// 导出目标落在数据区内（只读投影不变量）。
    PathInsideDataSection(String),
    Io(String),
    Render(String),
    /// 找不到内嵌字体资产。
    FontMissing(String),
}

impl std::fmt::Display for PdfExportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PdfExportError::PathInsideDataSection(m) => {
                write!(f, "PDF_EXPORT_PATH_INSIDE_DATA_SECTION: {m}")
            }
            PdfExportError::Io(m) => write!(f, "PDF_EXPORT_IO: {m}"),
            PdfExportError::Render(m) => write!(f, "PDF_EXPORT_RENDER: {m}"),
            PdfExportError::FontMissing(m) => write!(f, "PDF_EXPORT_FONT_MISSING: {m}"),
        }
    }
}

impl std::error::Error for PdfExportError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfExportRequest {
    pub project_root: PathBuf,
    /// 导出目标（绝对路径或项目相对路径）。
    pub target: String,
    pub title: String,
    pub paragraphs: Vec<String>,
    /// 可选字体覆盖（默认用仓库自带资产）。
    pub font_path: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PdfExportReport {
    pub target: String,
    pub pages: usize,
    pub paragraphs: usize,
    pub font: String,
    pub line_height_ratio: f32,
    /// 是否真的写进了文件（调用方据此避免「命令成功但没产物」）。
    pub bytes_written: u64,
    /// 字体子集化与字形覆盖遥测（加性字段，向后兼容旧版 TS/JSON 调用方）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_subset: Option<crate::pdf_subset::PdfFontSubsetReport>,
}

fn normalized(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 剥离 Windows canonicalize 产出的 `//?/` / `//?/UNC/` 逐字前缀，确保词法路径与规范化路径可一致比较。
pub(crate) fn strip_windows_verbatim_prefix(text: &str) -> &str {
    if let Some(rest) = text.strip_prefix("//?/UNC/") {
        rest
    } else if let Some(rest) = text.strip_prefix("//?/") {
        rest
    } else {
        text
    }
}

fn is_windows_drive_segment(seg: &str) -> bool {
    let b = seg.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn clean_export_segment(seg: &str) -> &str {
    let without_ads = seg.split(':').next().unwrap_or(seg);
    without_ads.trim_end_matches(['.', ' '])
}

pub(crate) fn has_illegal_colon(path_str: &str) -> bool {
    let replaced = path_str.replace('\\', "/");
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "?" || is_windows_drive_segment(seg) {
            continue;
        }
        if seg.contains(':') {
            return true;
        }
    }
    false
}

fn check_symlink_or_reparse_point(path: &Path) -> Result<bool, String> {
    crate::agent_gate_policy::check_symlink_or_reparse_point(path)
}

fn is_macos_system_symlink(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        matches!(path.to_str(), Some("/var" | "/tmp" | "/etc"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        false
    }
}

pub(crate) fn assert_no_symlink_in_path(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if ancestor.as_os_str().is_empty() || ancestor.file_name().is_none() {
            break;
        }
        if !is_macos_system_symlink(ancestor) && check_symlink_or_reparse_point(ancestor)? {
            return Err(format!(
                "export path '{}' traverses symlink or reparse point '{}'",
                path.display(),
                ancestor.display()
            ));
        }
    }
    Ok(())
}

pub(crate) fn canonicalize_existing_prefix(path: &Path) -> Result<Option<PathBuf>, String> {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path;
    loop {
        match cur.try_exists() {
            Ok(true) => {
                let mut base = std::fs::canonicalize(cur).map_err(|e| {
                    format!(
                        "failed to canonicalize existing prefix '{}': {e}",
                        cur.display()
                    )
                })?;
                for part in tail.into_iter().rev() {
                    base.push(part);
                }
                return Ok(Some(base));
            }
            Ok(false) => {}
            Err(e) => {
                return Err(format!(
                    "failed to inspect path prefix '{}': {e}",
                    cur.display()
                ));
            }
        }
        let Some(name) = cur.file_name() else {
            return Ok(None);
        };
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            return Ok(None);
        };
        cur = parent;
        if cur.as_os_str().is_empty() {
            return Ok(None);
        }
    }
}

fn check_segments_outside_data_sections(
    raw: &[String],
    folded: &[String],
    scope_desc: &str,
) -> Result<(), String> {
    if raw.iter().any(|s| s == "..") {
        return Err(format!("target escapes via '..': {scope_desc}"));
    }
    for seg in raw.iter().chain(folded.iter()) {
        if is_windows_drive_segment(seg) {
            continue;
        }
        let cleaned = clean_export_segment(seg);
        if FORBIDDEN_EXPORT_SEGMENTS.contains(&cleaned) {
            return Err(format!(
                "target '{scope_desc}' is inside data section '{cleaned}'"
            ));
        }
    }
    Ok(())
}

fn is_project_root_dir(dir: &Path) -> Result<bool, String> {
    let probe = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    let novel_dir = probe.join(".novel");
    match std::fs::symlink_metadata(&novel_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "refusing to trust symlinked project marker '{}'",
                    novel_dir.display()
                ));
            }
            if meta.is_dir() {
                return Ok(true);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "failed to inspect project marker '{}': {e}",
                novel_dir.display()
            ));
        }
    }
    let status_file = novel_dir.join("status.json");
    match std::fs::symlink_metadata(&status_file) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "refusing to trust symlinked project marker '{}'",
                    status_file.display()
                ));
            }
            Ok(meta.is_file())
        }
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                || e.kind() == std::io::ErrorKind::NotADirectory =>
        {
            Ok(false)
        }
        Err(e) => Err(format!(
            "failed to inspect project marker '{}': {e}",
            status_file.display()
        )),
    }
}

fn check_standalone_path_components(path: &Path, scope_desc: &str) -> Result<(), String> {
    let mut prefix = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::ParentDir => {
                return Err(format!("target escapes via '..': {scope_desc}"));
            }
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::CurDir => {
                prefix.push(comp.as_os_str());
            }
            std::path::Component::Normal(os_seg) => {
                let lower = os_seg.to_string_lossy().to_ascii_lowercase();
                let cleaned = clean_export_segment(&lower);
                if STRONG_DATA_SEGMENTS.contains(&cleaned) {
                    return Err(format!(
                        "target '{scope_desc}' is inside data section '{cleaned}'"
                    ));
                }
                if PROJECT_DATA_SEGMENTS.contains(&cleaned) && is_project_root_dir(&prefix)? {
                    return Err(format!(
                        "target '{scope_desc}' is inside project data section '{cleaned}'"
                    ));
                }
                prefix.push(os_seg);
            }
        }
    }
    Ok(())
}

/// 独立导出路径安全校验（DOCX / EPUB 等无 `project_root` 场景共用）：
/// 1. 基础安全校验：非空、无控制字节、有文件名、无非法 NTFS ADS `:`、无 `..`、无符号链接/Windows 重解析点；
/// 2. 强特征目录（`.novel` / `.niko-buddy` / `.qm-drafts`）始终禁止；
/// 3. 通用词段（`backups` / `wiki` / `qm` / `canon`）仅当其直接父目录为真实项目根（存在 `.novel` 目录或 `.novel/status.json`）时拦截，
///    放行 `D:\Backups\book.docx`、`D:\wiki\book.epub` 等合法项目外目录。
pub(crate) fn assert_standalone_export_path_safe(target: &Path) -> Result<(), String> {
    let raw_str = target.to_string_lossy();
    if raw_str.trim().is_empty() {
        return Err("export path must not be empty".to_string());
    }
    if raw_str.chars().any(|c| (c as u32) < 0x20) {
        return Err(format!("export path contains control bytes: {raw_str}"));
    }
    if target.file_name().is_none() {
        return Err(format!("export path has no file name: {raw_str}"));
    }
    if has_illegal_colon(&raw_str) {
        return Err(format!(
            "export path contains illegal NTFS ADS colon: {raw_str}"
        ));
    }

    let target_norm = normalized(target);
    let (raw, _) = crate::agent_gate_policy::normalized_lower_segments(
        strip_windows_verbatim_prefix(&target_norm),
    );
    if raw.iter().any(|s| s == "..") {
        return Err(format!("target escapes via '..': {raw_str}"));
    }

    check_standalone_path_components(target, &raw_str)?;
    assert_no_symlink_in_path(target)?;

    if let Some(canon) = canonicalize_existing_prefix(target)? {
        let canon_norm = normalized(&canon);
        let (c_raw, _) = crate::agent_gate_policy::normalized_lower_segments(
            strip_windows_verbatim_prefix(&canon_norm),
        );
        if c_raw.iter().any(|s| s == "..") {
            return Err(format!("target escapes via '..': {raw_str}"));
        }
        check_standalone_path_components(&canon, &raw_str)?;
    }
    Ok(())
}

/// 硬拦：导出目标若落在 `project_root` 内部，不得落在项目数据区内；
/// 若规范化后位于 `project_root` 外部，仅执行基础安全校验（非空、无控制字节、无非法 ADS、无 `..`、无符号链接、有文件名），
/// 不对项目外无关祖先目录（如 `D:\Backups\book.pdf`）套用项目数据区黑名单。
pub fn assert_export_path_outside_data_sections(
    project_root: &Path,
    target: &Path,
) -> Result<PathBuf, PdfExportError> {
    let raw_target_str = target.to_string_lossy();
    if raw_target_str.trim().is_empty() {
        return Err(PdfExportError::PathInsideDataSection(
            "target path must not be empty".to_string(),
        ));
    }
    if raw_target_str.chars().any(|c| (c as u32) < 0x20) {
        return Err(PdfExportError::PathInsideDataSection(format!(
            "target contains control bytes: {raw_target_str}"
        )));
    }
    if has_illegal_colon(&raw_target_str) {
        return Err(PdfExportError::PathInsideDataSection(format!(
            "target contains illegal ADS colon: {raw_target_str}"
        )));
    }

    let raw_target_norm = normalized(target);
    let (target_raw, _) = crate::agent_gate_policy::normalized_lower_segments(
        strip_windows_verbatim_prefix(&raw_target_norm),
    );
    if target_raw.iter().any(|s| s == "..") {
        return Err(PdfExportError::PathInsideDataSection(format!(
            "target escapes the project root: {raw_target_str}"
        )));
    }

    let resolved = if target.is_absolute() {
        target.to_path_buf()
    } else {
        project_root.join(target)
    };
    if resolved.file_name().is_none() {
        return Err(PdfExportError::PathInsideDataSection(format!(
            "target has no file name: {}",
            normalized(&resolved)
        )));
    }

    let resolved_text = normalized(&resolved);
    let root_text = normalized(project_root);
    let (res_raw, res_folded) = crate::agent_gate_policy::normalized_lower_segments(
        strip_windows_verbatim_prefix(&resolved_text),
    );
    let (root_raw, root_folded) = crate::agent_gate_policy::normalized_lower_segments(
        strip_windows_verbatim_prefix(&root_text),
    );

    if res_raw.iter().any(|s| s == "..") {
        return Err(PdfExportError::PathInsideDataSection(format!(
            "target escapes the project root: {resolved_text}"
        )));
    }

    let lex_in_project = (!target.is_absolute())
        || (!root_folded.is_empty() && res_folded.starts_with(&root_folded));
    if lex_in_project {
        if !root_folded.is_empty() && res_folded == root_folded {
            return Err(PdfExportError::PathInsideDataSection(format!(
                "target resolves to the project root: {resolved_text}"
            )));
        }
        let rel_folded = if !root_folded.is_empty() && res_folded.starts_with(&root_folded) {
            &res_folded[root_folded.len()..]
        } else {
            res_folded.as_slice()
        };
        let rel_raw = if !root_raw.is_empty() && res_raw.starts_with(&root_raw) {
            &res_raw[root_raw.len()..]
        } else if !root_folded.is_empty() && res_folded.starts_with(&root_folded) {
            rel_folded
        } else {
            res_raw.as_slice()
        };
        if rel_folded.is_empty() {
            return Err(PdfExportError::PathInsideDataSection(format!(
                "target resolves to the project root: {resolved_text}"
            )));
        }
        check_segments_outside_data_sections(rel_raw, rel_folded, &resolved_text)
            .map_err(PdfExportError::PathInsideDataSection)?;
    }

    assert_no_symlink_in_path(&resolved).map_err(PdfExportError::PathInsideDataSection)?;

    let canon_resolved =
        canonicalize_existing_prefix(&resolved).map_err(PdfExportError::PathInsideDataSection)?;
    let canon_root = match std::fs::canonicalize(project_root) {
        Ok(p) => Some(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(PdfExportError::PathInsideDataSection(format!(
                "failed to canonicalize project root '{}': {e}",
                project_root.display()
            )));
        }
    };
    if let (Some(canon_resolved), Some(canon_root)) = (canon_resolved, canon_root) {
        let canon_text = normalized(&canon_resolved);
        let canon_root_text = normalized(&canon_root);
        let (c_raw, c_folded) = crate::agent_gate_policy::normalized_lower_segments(
            strip_windows_verbatim_prefix(&canon_text),
        );
        let (cr_raw, cr_folded) = crate::agent_gate_policy::normalized_lower_segments(
            strip_windows_verbatim_prefix(&canon_root_text),
        );
        if !cr_folded.is_empty() && c_folded.starts_with(&cr_folded) {
            if c_folded == cr_folded {
                return Err(PdfExportError::PathInsideDataSection(format!(
                    "target resolves to the project root: {canon_text}"
                )));
            }
            let c_rel_folded = &c_folded[cr_folded.len()..];
            let c_rel_raw = if !cr_raw.is_empty() && c_raw.starts_with(&cr_raw) {
                &c_raw[cr_raw.len()..]
            } else {
                c_rel_folded
            };
            check_segments_outside_data_sections(c_rel_raw, c_rel_folded, &canon_text)
                .map_err(PdfExportError::PathInsideDataSection)?;
        }
    }

    Ok(resolved)
}

/// 解析内嵌字体：显式覆盖 → 项目资产（优先 `.ttf` 真子集化，回退 `.otf`）→ 可执行文件旁的资产。
pub fn resolve_cjk_font(
    project_root: &Path,
    override_path: Option<&Path>,
) -> Result<PathBuf, PdfExportError> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(explicit) = override_path {
        candidates.push(explicit.to_path_buf());
    }
    let font_names = [CJK_FONT_TTF_FILE, CJK_FONT_FILE];
    for font_name in font_names {
        candidates.push(project_root.join(FONT_ASSET_DIR).join(font_name));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for font_name in font_names {
                candidates.push(dir.join("assets").join("fonts").join(font_name));
                candidates.push(
                    dir.join("..")
                        .join("..")
                        .join("..")
                        .join(FONT_ASSET_DIR)
                        .join(font_name),
                );
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
        PdfExportError::FontMissing(format!(
            "embedded font {CJK_FONT_TTF_FILE} or {CJK_FONT_FILE} not found under {FONT_ASSET_DIR}"
        ))
    })
}

/// 每行可容纳的字符数（中文按全宽计）。确定性、无外部依赖。
fn chars_per_line(font_size: f32, page_width_pt: f32) -> usize {
    let usable = (page_width_pt - PAGE_MARGIN_PT * 2.0).max(font_size);
    // 全宽字符约占一个字号宽度。
    (usable / font_size).floor().max(1.0) as usize
}

/// 按字符硬折行（中文无需空格分词；超长行不丢字）。
fn wrap_paragraph(paragraph: &str, width: usize) -> Vec<String> {
    let chars: Vec<char> = paragraph.chars().collect();
    if chars.is_empty() {
        return vec![String::new()];
    }
    chars
        .chunks(width)
        .map(|chunk| chunk.iter().collect::<String>())
        .collect()
}

struct PdfTempGuard {
    path: PathBuf,
    armed: bool,
}

impl PdfTempGuard {
    fn new(target: &Path) -> Result<Self, PdfExportError> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent).map_err(|e| PdfExportError::Io(e.to_string()))?;
        for _ in 0..1024 {
            let seq = SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = parent.join(format!(".nb-pdf-{}-{seq}.tmp", std::process::id()));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)
            {
                Ok(file) => {
                    // 立即关闭句柄以防 Windows 占用冲突，由 pdfium 覆写该唯一临时文件
                    drop(file);
                    return Ok(Self {
                        path: tmp,
                        armed: true,
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(PdfExportError::Io(e.to_string())),
            }
        }
        Err(PdfExportError::Io(
            "failed to allocate unique temporary pdf file".to_string(),
        ))
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PdfTempGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

struct SubsetFontTempGuard {
    path: PathBuf,
}

fn subset_temp_thread_prefix() -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::thread::current().id().hash(&mut hasher);
    format!(
        ".nb-pdf-subset-{}-{:x}-",
        std::process::id(),
        hasher.finish()
    )
}

impl SubsetFontTempGuard {
    fn new_in(dir: &Path, bytes: &[u8]) -> Result<Self, String> {
        use std::io::Write;
        static FONT_SEQ: AtomicU64 = AtomicU64::new(0);
        std::fs::create_dir_all(dir).map_err(|e| format!("create subset temp dir: {e}"))?;
        let prefix = subset_temp_thread_prefix();
        for _ in 0..1024 {
            let seq = FONT_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = dir.join(format!("{prefix}{seq}.ttf"));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)
            {
                Ok(mut file) => {
                    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
                        drop(file);
                        let _ = std::fs::remove_file(&tmp);
                        return Err(format!("write subset temp font: {e}"));
                    }
                    drop(file);
                    return Ok(Self { path: tmp });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("create subset temp font: {e}")),
            }
        }
        Err("failed to allocate unique temporary subset font file".to_string())
    }
}

impl Drop for SubsetFontTempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn demote_font_subset_report(report: &mut crate::pdf_subset::PdfFontSubsetReport, reason: String) {
    report.subset_applied = false;
    report.subset_bytes = report.original_bytes;
    report.bytes_saved = 0;
    report.reduction_ratio = 0.0;
    report.retained_glyphs = report.total_glyphs;
    report.fallback_reason = Some(reason);
}

fn prepare_subset_font(
    font_path: &Path,
    text_slices: &[&str],
) -> (
    Option<crate::pdf_subset::PdfFontSubsetReport>,
    Option<SubsetFontTempGuard>,
) {
    let (mut font_subset, subset_bytes_opt) =
        match crate::pdf_subset::inspect_or_subset_font_file_with_bytes(font_path, text_slices) {
            Ok((report, bytes)) => (Some(report), bytes),
            Err(err) => {
                log::warn!("[pdf_export] font subset inspect failed, using original font: {err}");
                return (None, None);
            }
        };
    let guard = match subset_bytes_opt {
        Some(bytes) => match SubsetFontTempGuard::new_in(&std::env::temp_dir(), &bytes) {
            Ok(guard) => Some(guard),
            Err(err) => {
                log::warn!("[pdf_export] write subset temp font failed, falling back: {err}");
                if let Some(report) = font_subset.as_mut() {
                    demote_font_subset_report(report, format!("subset temp write failed: {err}"));
                }
                None
            }
        },
        None => {
            if let Some(report) = font_subset.as_ref() {
                log::info!(
                    "[pdf_export] font '{}' subset skipped (outline={}, reason={:?}); embedding original font",
                    font_path.display(),
                    report.outline_format,
                    report.fallback_reason
                );
            }
            None
        }
    };
    (font_subset, guard)
}

fn load_export_font(
    document: &mut pdfium_render::prelude::PdfDocument<'_>,
    font_path: &Path,
    subset_guard: &mut Option<SubsetFontTempGuard>,
    font_subset: &mut Option<crate::pdf_subset::PdfFontSubsetReport>,
) -> Result<pdfium_render::prelude::PdfFontToken, PdfExportError> {
    if let Some(guard) = subset_guard.as_ref() {
        match document.fonts_mut().load_type1_from_file(&guard.path, true) {
            Ok(token) => return Ok(token),
            Err(subset_err) => {
                log::warn!(
                    "[pdf_export] load subset font '{}' failed, falling back to original: {subset_err}",
                    guard.path.display()
                );
                subset_guard.take();
                if let Some(report) = font_subset.as_mut() {
                    demote_font_subset_report(
                        report,
                        format!(
                            "subset font load failed, fell back to original font: {subset_err}"
                        ),
                    );
                }
            }
        }
    }
    document
        .fonts_mut()
        .load_type1_from_file(font_path, true)
        .map_err(|e| PdfExportError::Render(format!("load font failed: {e}")))
}

/// 生成 PDF。同步实现（BLOCKING-5 锁序不变量）：
/// 1. 先持 `PDFIUM_LOCK` (T5) 渲染到同目录唯一临时文件 `.nb-pdf-{pid}-{seq}.tmp`；
/// 2. 显式 `drop(document)` 与 `drop(_guard)` 释放 `PDFIUM_LOCK` (T5)；
/// 3. 再获取 `lock_file_mutations()` (T4)，二次校验目标非符号链接/非数据区后原子替换。
pub fn export_pdf(request: &PdfExportRequest) -> Result<PdfExportReport, PdfExportError> {
    use pdfium_render::prelude::*;

    let target = assert_export_path_outside_data_sections(
        &request.project_root,
        Path::new(&request.target),
    )?;
    let font_path = resolve_cjk_font(&request.project_root, request.font_path.as_deref())?;
    let mut text_slices: Vec<&str> = Vec::with_capacity(request.paragraphs.len() + 1);
    if !request.title.trim().is_empty() {
        text_slices.push(request.title.as_str());
    }
    for p in &request.paragraphs {
        text_slices.push(p.as_str());
    }
    let (mut font_subset, mut subset_guard) = prepare_subset_font(&font_path, &text_slices);

    let mut temp_guard = PdfTempGuard::new(&target)?;

    let pages = {
        let _guard = crate::commands::fs::lock_pdfium();
        let pdfium = crate::commands::fs::pdfium().map_err(PdfExportError::Render)?;
        let mut document = pdfium
            .create_new_pdf()
            .map_err(|e| PdfExportError::Render(e.to_string()))?;

        let font_size = DEFAULT_FONT_SIZE_PT;
        let line_height = font_size * LINE_HEIGHT_RATIO;
        let font_token = load_export_font(
            &mut document,
            &font_path,
            &mut subset_guard,
            &mut font_subset,
        )?;

        let width = chars_per_line(font_size, PdfPagePaperSize::a4().width().value);
        let mut pages = 0usize;
        let mut cursor_y = A4_HEIGHT_PT - PAGE_MARGIN_PT;
        let mut page = document
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::a4())
            .map_err(|e| PdfExportError::Render(e.to_string()))?;
        pages += 1;

        let mut index = 0usize;
        for paragraph in &request.paragraphs {
            for line in wrap_paragraph(paragraph, width) {
                if cursor_y <= PAGE_MARGIN_PT {
                    page = document
                        .pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| PdfExportError::Render(e.to_string()))?;
                    pages += 1;
                    cursor_y = A4_HEIGHT_PT - PAGE_MARGIN_PT;
                    index = 0;
                }
                let mut object =
                    PdfPageTextObject::new(&document, line, font_token, PdfPoints::new(font_size))
                        .map_err(|e| PdfExportError::Render(format!("text object failed: {e}")))?;
                object
                    .translate(PdfPoints::new(PAGE_MARGIN_PT), PdfPoints::new(cursor_y))
                    .map_err(|e| PdfExportError::Render(format!("place text failed: {e}")))?;
                page.objects_mut()
                    .insert_object_at_index(index, PdfPageObject::Text(object))
                    .map_err(|e| PdfExportError::Render(format!("insert object failed: {e}")))?;
                index += 1;
                cursor_y -= line_height;
            }
            // 段间空一行，仍按 1.5 行距计。
            cursor_y -= line_height;
        }

        document
            .save_to_file(&temp_guard.path)
            .map_err(|e| PdfExportError::Render(format!("save failed: {e}")))?;
        // BLOCKING-5：按 page → document → PDFIUM_LOCK (T5) 顺序显式释放，绝不持 T5 再取 T4！
        drop(page);
        drop(document);
        drop(_guard);
        pages
    };
    drop(subset_guard);

    let bytes_written = {
        let _mutation = crate::commands::fs::lock_file_mutations().map_err(PdfExportError::Io)?;
        assert_export_path_outside_data_sections(&request.project_root, &target)?;
        if check_symlink_or_reparse_point(&target).map_err(PdfExportError::Io)? {
            return Err(PdfExportError::PathInsideDataSection(format!(
                "target '{}' is a symlink or reparse point",
                target.display()
            )));
        }
        std::fs::rename(&temp_guard.path, &target)
            .map_err(|e| PdfExportError::Io(format!("atomic replace failed: {e}")))?;
        temp_guard.disarm();
        std::fs::metadata(&target)
            .map(|m| m.len())
            .map_err(|e| PdfExportError::Io(e.to_string()))?
    };

    let resolved_font_name = font_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CJK_FONT_FILE)
        .to_string();

    Ok(PdfExportReport {
        target: normalized(&target),
        pages,
        paragraphs: request.paragraphs.len(),
        font: resolved_font_name,
        line_height_ratio: LINE_HEIGHT_RATIO,
        bytes_written,
        font_subset,
    })
}

// ── Tauri 命令 ──────────────────────────────────────────────────────────────

pub mod api {
    use super::*;

    #[tauri::command]
    pub async fn export_pdf(
        project_path: String,
        target: String,
        title: String,
        paragraphs: Vec<String>,
    ) -> Result<PdfExportReport, String> {
        crate::panic_guard::run_guarded_async("export_pdf", async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
            let safe_target = assert_export_path_outside_data_sections(
                Path::new(&project_path),
                Path::new(&target),
            )
            .map_err(|e| e.to_string())?;
            crate::fs_scope::assert_path(&safe_target, crate::fs_scope::Access::Write)?;

            tauri::async_runtime::spawn_blocking(move || {
                crate::panic_guard::run_guarded("export_pdf", || {
                    let request = PdfExportRequest {
                        project_root: PathBuf::from(&project_path),
                        target: safe_target.to_string_lossy().to_string(),
                        title,
                        paragraphs,
                        font_path: None,
                    };
                    super::export_pdf(&request).map_err(|e| e.to_string())
                })
            })
            .await
            .map_err(|e| format!("export_pdf blocking task join error: {e}"))?
        })
        .await
    }
}

#[cfg(test)]
mod pdfexport {
    use super::*;

    fn repo_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("repo root")
            .to_path_buf()
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-pdf-export-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn rejects_path_inside_novel() {
        let root = repo_root();
        let err =
            assert_export_path_outside_data_sections(&root, Path::new(".novel/exports/book.pdf"))
                .expect_err("数据区必须拒绝");
        assert!(
            matches!(err, PdfExportError::PathInsideDataSection(_)),
            "got {err:?}"
        );
        assert!(err.to_string().contains("PATH_INSIDE_DATA_SECTION"));

        // 绝对路径落在数据区同样拒绝。
        assert!(assert_export_path_outside_data_sections(
            &root,
            &root.join(".novel").join("book.pdf")
        )
        .is_err());
    }

    #[test]
    fn rejects_path_inside_qm() {
        let root = repo_root();
        let err = assert_export_path_outside_data_sections(&root, Path::new("QM/exports/book.pdf"))
            .expect_err("QM 必须拒绝");
        assert!(matches!(err, PdfExportError::PathInsideDataSection(_)));
        assert!(
            assert_export_path_outside_data_sections(&root, Path::new(".niko-buddy/book.pdf"))
                .is_err()
        );
        assert!(
            assert_export_path_outside_data_sections(&root, Path::new("backups/a/b.pdf")).is_err()
        );
        // 越界同样拒绝。
        assert!(
            assert_export_path_outside_data_sections(&root, Path::new("../escape.pdf")).is_err()
        );
    }

    #[test]
    fn accepts_export_target_outside_data_sections() {
        let root = repo_root();
        let ok = assert_export_path_outside_data_sections(&root, Path::new("exports/book.pdf"))
            .expect("数据区之外应通过");
        assert!(
            ok.to_string_lossy().ends_with("exports/book.pdf")
                || ok.to_string_lossy().ends_with("exports\\book.pdf")
        );
        // 长得像数据区但路径段不同的目录不受影响。
        assert!(assert_export_path_outside_data_sections(
            &root,
            Path::new("book/.novelish/notes.pdf")
        )
        .is_ok());
    }

    #[test]
    fn rejects_case_variants_ads_trailing_dots_and_extra_data_sections() {
        let root = repo_root();
        for bad in [
            "qm/out.pdf",
            "Qm./out.pdf",
            "QM:ads/out.pdf",
            "exports/book.pdf:stream",
            "wiki/out.pdf",
            "WiKi/out.pdf",
            "canon/out.pdf",
            ".qm-drafts/out.pdf",
            ".NOVEL/out.pdf",
            "exports/../QM/out.pdf",
        ] {
            assert!(
                assert_export_path_outside_data_sections(&root, Path::new(bad)).is_err(),
                "expected project export guard to reject {bad:?}"
            );
        }
        // 独立导出对强特征目录、ADS 与 `..` 始终无条件拒绝。
        for always_bad in [
            "QM:ads/out.docx",
            "exports/book.docx:stream",
            ".qm-drafts/out.docx",
            ".NOVEL/out.docx",
            ".niko-buddy/out.epub",
            ".git/config",
            ".GIT/hooks/pre-commit.pdf",
            "exports/../QM/out.docx",
        ] {
            assert!(
                assert_standalone_export_path_safe(Path::new(always_bad)).is_err(),
                "expected standalone export guard to reject {always_bad:?}"
            );
        }
        assert!(assert_standalone_export_path_safe(Path::new("exports/book.docx")).is_ok());
    }

    #[test]
    fn allows_external_backups_and_wiki_while_blocking_real_project_data_sections() {
        let base =
            std::env::temp_dir().join(format!("niko-pdf-guard-r2-01-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("my-novel");
        std::fs::create_dir_all(project.join(".novel")).expect("mkdir .novel");
        let external_backups = base.join("Backups");
        let external_wiki = base.join("wiki");
        std::fs::create_dir_all(&external_backups).expect("mkdir Backups");
        std::fs::create_dir_all(&external_wiki).expect("mkdir wiki");

        // 1) 项目外合法目录（Backups/wiki）放行 PDF / DOCX / EPUB
        assert!(
            assert_export_path_outside_data_sections(&project, &external_backups.join("book.pdf"))
                .is_ok(),
            "项目外 Backups/book.pdf 不应被误杀"
        );
        assert!(
            assert_export_path_outside_data_sections(&project, &external_wiki.join("book.pdf"))
                .is_ok(),
            "项目外 wiki/book.pdf 不应被误杀"
        );
        assert!(
            assert_standalone_export_path_safe(&external_backups.join("book.docx")).is_ok(),
            "独立导出到非项目根下的 Backups/book.docx 应放行"
        );
        assert!(
            assert_standalone_export_path_safe(&external_wiki.join("book.epub")).is_ok(),
            "独立导出到非项目根下的 wiki/book.epub 应放行"
        );

        // 2) 真实项目根（含 .novel/）下的数据区目录仍严格拒绝
        for bad_rel in [
            "QM/book.docx",
            "Qm./book.docx",
            "backups/book.epub",
            "wiki/book.docx",
            "canon/book.epub",
            ".novel/book.docx",
            ".niko-buddy/book.epub",
            ".qm-drafts/book.docx",
            ".git/config",
            ".git/hooks/pre-commit",
        ] {
            let bad_path = project.join(bad_rel);
            assert!(
                assert_standalone_export_path_safe(&bad_path).is_err(),
                "真实项目根下的 {bad_rel} 必须被独立导出拦截"
            );
            assert!(
                assert_export_path_outside_data_sections(&project, &bad_path).is_err(),
                "真实项目根下的 {bad_rel} 必须被项目导出拦截"
            );
        }

        // 3) 若项目本身位于名为 Backups 的外层目录下，项目内 exports/ 仍放行，而项目内 backups/ 仍拦截
        let nested_project = external_backups.join("nested-novel");
        std::fs::create_dir_all(nested_project.join(".novel")).expect("mkdir nested .novel");
        assert!(assert_export_path_outside_data_sections(
            &nested_project,
            &nested_project.join("exports").join("book.pdf")
        )
        .is_ok());
        assert!(assert_standalone_export_path_safe(
            &nested_project.join("exports").join("book.docx")
        )
        .is_ok());
        assert!(assert_export_path_outside_data_sections(
            &nested_project,
            &nested_project.join("backups").join("book.pdf")
        )
        .is_err());
        assert!(assert_standalone_export_path_safe(
            &nested_project.join("backups").join("book.epub")
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn line_spacing_is_fixed_at_one_point_five() {
        assert_eq!(LINE_HEIGHT_RATIO, 1.5);
        let advance = DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO;
        assert_eq!(advance, 16.5);
        // 折行是确定性的且不丢字。
        let lines = wrap_paragraph("中文字符测试内容", 4);
        assert_eq!(lines, vec!["中文字符", "测试内容"]);
        assert_eq!(wrap_paragraph("", 10), vec![String::new()]);
    }

    #[test]
    fn embedded_cjk_font_asset_exists() {
        let font = resolve_cjk_font(&repo_root(), None).expect("字体资产必须存在");
        let size = std::fs::metadata(&font).expect("font metadata").len();
        assert!(size > 1_000_000, "字体资产过小：{size} bytes");
        assert!(font.to_string_lossy().contains(CJK_FONT_TTF_FILE));
    }

    /// pdfium 动态库可用性：CI 极简环境可能没有（见 commands::fs::pdfium_dynamic_library_present），
    /// 渲染类用例据此跳过而非误报缺陷。
    fn pdfium_available() -> bool {
        crate::commands::fs::pdfium_dynamic_library_present()
    }

    /// 生成 F-008 交付样本 docs/p5/f008-sample.pdf（返回报告与段落，供断言复用）。
    fn write_f008_sample(root: &std::path::Path) -> (PdfExportReport, Vec<String>) {
        let out_dir = root.join("docs").join("p5");
        std::fs::create_dir_all(&out_dir).expect("mkdir docs/p5");
        let target = out_dir.join("f008-sample.pdf");
        let paragraphs: Vec<String> = (0..3)
            .map(|i| {
                format!(
                    "第{}段：林舟推开门，屋里的灯还亮着。夜色从窗缝里渗进来。",
                    i + 1
                )
            })
            .collect();
        let report = export_pdf(&PdfExportRequest {
            project_root: root.to_path_buf(),
            target: target.to_string_lossy().to_string(),
            title: "F-008 样本".to_string(),
            paragraphs: paragraphs.clone(),
            font_path: None,
        })
        .expect("导出应成功");
        (report, paragraphs)
    }

    /// 真实生成一份中文 PDF 并做机械核验：字体已嵌入 + 中文可回读 + 页数一致。
    #[test]
    fn exports_cjk_sample_with_embedded_font() {
        if !pdfium_available() {
            eprintln!("skip: pdfium 动态库不可用，跳过导出用例");
            return;
        }
        // pdfium 动态库由 `commands::fs::pdfium_candidate_paths()` 在源码树内自动发现
        // （仓库自带 `src-tauri/pdfium/pdfium.dll` / `libpdfium.dylib` / `libpdfium.so`），
        // 无需测试注入环境变量。
        let root = repo_root();
        let (report, paragraphs) = write_f008_sample(&root);
        let target = root.join("docs").join("p5").join("f008-sample.pdf");

        assert!(
            report.bytes_written > 10_000,
            "产物过小：{}",
            report.bytes_written
        );
        assert!(report.pages >= 1);
        assert_eq!(report.font, CJK_FONT_TTF_FILE);
        assert_eq!(report.line_height_ratio, 1.5);
        assert!(
            report.bytes_written < 1_500_000,
            "TrueType 子集化后单章样本 PDF 应小于 1.5 MB，实际：{} bytes",
            report.bytes_written
        );
        let sub = report
            .font_subset
            .as_ref()
            .expect("bundled TrueType font must emit subset report");
        assert_eq!(sub.outline_format, "truetype_glyf");
        assert!(
            sub.subset_applied,
            "bundled TrueType font must apply real subsetting, got fallback: {:?}",
            sub.fallback_reason
        );
        assert!(sub.bytes_saved > 20_000_000);

        let bytes = std::fs::read(&target).expect("read pdf");
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            text.contains("NotoSerifCJKsc"),
            "PDF 内未出现嵌入字体名（字体未嵌入？）"
        );

        // 回读：页数与中文内容一致 → 文本对象确实带着 CJK 内容写入。
        {
            let _guard = crate::commands::fs::lock_pdfium();
            let pdfium = crate::commands::fs::pdfium().expect("pdfium");
            let doc = pdfium
                .load_pdf_from_file(&target, None)
                .expect("reload exported pdf");
            assert_eq!(doc.pages().len() as usize, report.pages);
            let first = doc.pages().get(0).expect("page 0");
            let extracted = first.text().expect("page text").all();
            // 注意：pdfium + Noto Serif CJK 会把部分汉字回读为康熙部首等价字符
            // （舟 -> U+2F88、门 -> U+2ED4、色 -> U+2F8A、里 -> U+2F8B 等），字形本身正确。
            // 因此这里断言未受影响的字形 + 长度量级，而不是逐字相等。
            assert!(extracted.contains("推开"), "回读文本缺少中文：{extracted}");
            assert!(extracted.contains("亮着"), "回读文本缺少中文：{extracted}");
            assert!(
                extracted.chars().count() >= paragraphs[0].chars().count(),
                "回读文本长度异常：{extracted}"
            );
        }
    }

    /// 空段（空行）导出探针：wrap_paragraph 对空段返回 [""]，空串直接进
    /// PdfPageTextObject::new —— 若 pdfium 拒绝空串，含空行章节的导出会整体失败。
    #[test]
    fn exports_with_empty_paragraphs() {
        if !pdfium_available() {
            eprintln!("skip: pdfium 动态库不可用，跳过导出用例");
            return;
        }
        let root = repo_root();
        let out_dir = root.join("docs").join("p5");
        std::fs::create_dir_all(&out_dir).expect("mkdir docs/p5");
        let target = out_dir.join("empty-paragraph-probe.pdf");
        let report = export_pdf(&PdfExportRequest {
            project_root: root.clone(),
            target: target.to_string_lossy().to_string(),
            title: "空段探针".to_string(),
            paragraphs: vec![
                "首段内容".to_string(),
                String::new(),
                "空行之后的内容".to_string(),
            ],
            font_path: None,
        })
        .expect("含空行导出应成功");
        assert!(report.pages >= 1);
        let _ = std::fs::remove_file(&target);
    }

    /// 渲染 PDF 第 1 页并量测文本行带：返回 (行带质心 px, 页高 pt, 图像高 px)。
    /// 量测对象是**渲染像素**而非生成代码里的常量，因此能独立验证声明的行距。
    fn render_and_measure(
        pdf_path: &std::path::Path,
        png_path: Option<&std::path::Path>,
        scale: f32,
    ) -> (Vec<(f64, u32)>, f64, u32) {
        use pdfium_render::prelude::*;
        let _guard = crate::commands::fs::lock_pdfium();
        let pdfium = crate::commands::fs::pdfium().expect("pdfium");
        let doc = pdfium.load_pdf_from_file(pdf_path, None).expect("load pdf");
        assert!(!doc.pages().is_empty(), "PDF 至少一页");
        let page = doc.pages().get(0).expect("page 0");
        let page_h_pt = page.height().value as f64;

        let cfg = PdfRenderConfig::new().scale_page_by_factor(scale);
        let img = page
            .render_with_config(&cfg)
            .expect("render page 0")
            .as_image()
            .expect("bitmap -> image")
            .to_luma8();
        if let Some(p) = png_path {
            img.save_with_format(p, image::ImageFormat::Png)
                .expect("save png");
        }

        let (w, h) = img.dimensions();
        // 背景 = 出现次数最多的灰度（不假定页面色极性）。
        let mut hist = [0u32; 256];
        for p in img.pixels() {
            hist[p.0[0] as usize] += 1;
        }
        let bg = hist
            .iter()
            .enumerate()
            .max_by_key(|(_, c)| **c)
            .map(|(i, _)| i as i32)
            .expect("histogram non-empty");

        // 逐行墨迹量 → 文本行带 → 带质心（行位置的稳健代理）。
        let mut rows = vec![0u32; h as usize];
        for (i, p) in img.pixels().enumerate() {
            if (p.0[0] as i32 - bg).abs() > 64 {
                rows[i / w as usize] += 1;
            }
        }
        let mut bands: Vec<(f64, u32)> = Vec::new();
        let mut cur: Option<(usize, u32, f64)> = None; // last_row, ink, weighted
        for (y, ink) in rows.iter().enumerate() {
            if *ink == 0 {
                continue;
            }
            match cur.as_mut() {
                Some((last, total, weighted)) if y - *last <= 2 => {
                    *last = y;
                    *total += ink;
                    *weighted += (y as f64) * (*ink as f64);
                }
                Some((last, total, weighted)) => {
                    bands.push((*weighted / *total as f64, *total));
                    *last = y;
                    *total = *ink;
                    *weighted = (y as f64) * (*ink as f64);
                }
                None => cur = Some((y, *ink, (y as f64) * (*ink as f64))),
            }
        }
        if let Some((_, total, weighted)) = cur {
            bands.push((weighted / total as f64, total));
        }
        // 噪声带（几乎无墨迹）剔除。
        let bands: Vec<(f64, u32)> = bands.into_iter().filter(|(_, t)| *t >= 50).collect();
        (bands, page_h_pt, h)
    }

    fn deltas_pt(bands: &[(f64, u32)], page_h_pt: f64, px_h: u32) -> Vec<f64> {
        let pt_per_px = page_h_pt / px_h as f64;
        bands
            .windows(2)
            .map(|w| (w[1].0 - w[0].0) * pt_per_px)
            .collect()
    }

    /// F-008 目视证据链：把交付样本第 1 页用 pdfium **渲染**成 PNG，并从渲染像素量测行距。
    /// 边界声明：本用例产出的是客观渲染证据 + 机械量测，**不构成人工目视结论**；
    /// 人工目视仍需用户用系统阅读器确认。
    #[test]
    fn renders_sample_page_and_measures_line_spacing() {
        if !pdfium_available() {
            eprintln!("skip: pdfium 动态库不可用，跳过渲染量测用例");
            return;
        }
        let root = repo_root();
        let pdf_path = root.join("docs").join("p5").join("f008-sample.pdf");
        if !pdf_path.exists() {
            // 交付样本由 exports_cjk_sample_with_embedded_font 生成，但 cargo test 并行
            // 不保证其先落地（CI 全新 checkout 必缺失）——缺失时就地补生成，消除顺序依赖。
            let _ = write_f008_sample(&root);
        }
        let png_path = root.join("docs").join("p5").join("f008-sample-p1.png");

        let (bands, page_h_pt, px_h) = render_and_measure(&pdf_path, Some(&png_path), 2.0);
        let deltas = deltas_pt(&bands, page_h_pt, px_h);
        let png_bytes = std::fs::metadata(&png_path).map(|m| m.len()).unwrap_or(0);

        // 客观灰度统计 + 首行放大裁剪：给人工/多模态目视提供不需要缩放就能看清的素材。
        let (min_luma, dark_px, bg_luma, crop_path, crop_size) = {
            let img = image::open(&png_path).expect("open png").to_luma8();
            let mut min_luma = 255u8;
            let mut dark_px = 0usize;
            let mut hist = [0u32; 256];
            for p in img.pixels() {
                let v = p.0[0];
                hist[v as usize] += 1;
                if v < min_luma {
                    min_luma = v;
                }
                if v < 128 {
                    dark_px += 1;
                }
            }
            let bg_luma = hist
                .iter()
                .enumerate()
                .max_by_key(|(_, c)| **c)
                .map(|(i, _)| i as u8)
                .unwrap_or(255);
            let (w, h) = img.dimensions();
            let cy = bands[0].0.round() as u32;
            let top = cy.saturating_sub(24).min(h.saturating_sub(1));
            let bottom = (cy + 24).min(h);
            let crop = image::imageops::crop_imm(&img, 0, top, w, bottom - top).to_image();
            let crop_path = pdf_path.with_file_name("f008-sample-p1-line1.png");
            crop.save_with_format(&crop_path, image::ImageFormat::Png)
                .expect("save crop");
            let crop_size = std::fs::metadata(&crop_path).map(|m| m.len()).unwrap_or(0);
            (min_luma, dark_px, bg_luma, crop_path, crop_size)
        };
        println!(
            "[F-008] 灰度：背景={bg_luma}, 最暗={min_luma}, 深色像素={dark_px}, 首行裁剪={} ({} bytes)",
            crop_path.display(),
            crop_size
        );

        println!(
            "[F-008] PNG={} ({} bytes), 图像高 {} px, 页高 {:.0}pt",
            png_path.display(),
            png_bytes,
            px_h,
            page_h_pt
        );
        for (i, (y, ink)) in bands.iter().enumerate() {
            println!("[F-008] 行带{i}: 质心 y={y:.1}px 墨迹={ink}");
        }
        let shown: Vec<String> = deltas.iter().map(|d| format!("{d:.2}")).collect();
        println!("[F-008] 相邻行带间距(pt): {}", shown.join(", "));

        assert!(
            png_bytes > 10_000,
            "PNG 过小，渲染可能失败：{png_bytes} bytes"
        );
        assert!(
            dark_px > 5_000,
            "渲染结果深色像素过少（{dark_px}），文字可能未真正绘制"
        );
        // 样本 = 3 个单行段落，无折行；因此能测到的是**段间距**（段间空一行 = 2 × 1.5 × 11 = 33pt）。
        assert_eq!(bands.len(), 3, "样本应恰好 3 个文本行带（3 个单行段落）");
        let expected_para = (DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO * 2.0) as f64;
        for d in &deltas {
            assert!(
                (*d - expected_para).abs() <= 0.8,
                "段间距应为 {expected_para}pt（1.5 行距 + 段间空一行），实测 {d:.2}pt，全部：{deltas:?}"
            );
        }
    }

    /// 折行段落的**段内行距**硬判据：量测对象是临时生成的多行 PDF
    /// （不入库，避免把测量用例污染到交付样本），确认 11pt 字号的行基线差 = 16.5pt。
    #[test]
    fn wrapped_lines_keep_one_point_five_leading() {
        if !pdfium_available() {
            eprintln!("skip: pdfium 动态库不可用，跳过折行量测用例");
            return;
        }
        let root = repo_root();
        let tmp = temp_dir("lead");
        let target = tmp.join("wrap.pdf");
        let font = resolve_cjk_font(&root, None).expect("字体资产");
        // 130 字 -> 按 43 字/行折成 4 行，足以量测段内行距。
        let long: String =
            "林舟推开门，屋里的灯还亮着。夜色从窗缝里渗进来，落在桌角的信纸上。".repeat(4);
        let report = export_pdf(&PdfExportRequest {
            project_root: tmp.clone(),
            target: target.to_string_lossy().to_string(),
            title: "折行量测".to_string(),
            paragraphs: vec![long.clone()],
            font_path: Some(font.clone()),
        })
        .expect("导出折行样本");
        assert!(report.bytes_written > 10_000);

        let (bands, page_h_pt, px_h) = render_and_measure(&target, None, 2.0);
        let deltas = deltas_pt(&bands, page_h_pt, px_h);
        println!(
            "[F-008] 折行段落：{} 字 -> {} 行带，段内行距(pt) {:?}",
            long.chars().count(),
            bands.len(),
            deltas.iter().map(|d| format!("{d:.2}")).collect::<Vec<_>>()
        );
        assert!(
            bands.len() >= 3,
            "折行样本行带过少（{}），无法量测段内行距",
            bands.len()
        );
        let expected = (DEFAULT_FONT_SIZE_PT * LINE_HEIGHT_RATIO) as f64;
        for d in &deltas {
            assert!(
                (*d - expected).abs() <= 0.8,
                "段内行距应为 {expected}pt（11pt × 1.5），实测 {d:.2}pt，全部：{deltas:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn api_export_pdf_enforces_fs_scope_and_blocks_git_directory() {
        let base = temp_dir("api-scope");
        let project = base.join("unregistered-proj");
        std::fs::create_dir_all(&project).expect("mkdir proj");
        let target = project.join("exports").join("out.pdf");

        let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
            tauri::async_runtime::block_on(api::export_pdf(
                project.to_string_lossy().to_string(),
                target.to_string_lossy().to_string(),
                "test".to_string(),
                vec!["line".to_string()],
            ))
        })
        .expect_err("unregistered project must fail fs_scope");
        assert!(scope_err.contains("FS_SCOPE_DENIED"), "got: {scope_err}");

        assert!(
            assert_export_path_outside_data_sections(&project, Path::new(".git/config")).is_err()
        );
        assert!(assert_standalone_export_path_safe(Path::new(".git/out.docx")).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn collects_otf_font_subset_telemetry_and_deserializes_legacy_report_compatibly() {
        let legacy_json = serde_json::json!({
            "target": "exports/book.pdf",
            "pages": 2,
            "paragraphs": 3,
            "font": CJK_FONT_FILE,
            "line_height_ratio": 1.5,
            "bytes_written": 2048
        });
        let decoded: PdfExportReport = serde_json::from_value(legacy_json).expect("legacy serde");
        assert!(decoded.font_subset.is_none());

        // DEF-05: 仓库默认内嵌字体已切换为 TrueType (glyf) 版本，默认中文导出真实触发子集化
        let root = repo_root();
        let font = resolve_cjk_font(&root, None).expect("embedded NotoSerifCJKsc-Regular.ttf");
        let report = crate::pdf_subset::inspect_or_subset_font_file(
            &font,
            &["第一章 林舟推开门", "夜色从窗缝里渗进来"],
        )
        .expect("TrueType subsetting telemetry from embedded CJK font");
        assert_eq!(report.outline_format, "truetype_glyf");
        assert!(report.subset_applied);
        assert!(report.original_bytes > 1_000_000);
        assert!(report.bytes_saved > 20_000_000);
        assert!(report.unique_codepoints >= 10);
        assert!(report.mapped_glyphs >= 10);
        assert!(report.total_glyphs > 10_000);
    }

    #[test]
    fn exports_3000_char_cjk_chapter_under_1_5_mb_with_ttf_subsetting() {
        if !pdfium_available() {
            eprintln!("skip: pdfium 动态库不可用，跳过 3000 字章节导出体积回归用例");
            return;
        }
        let base = std::env::temp_dir().join(format!("nb-pdf-3k-chapter-{}", uuid::Uuid::new_v4()));
        let exports_dir = base.join("exports");
        std::fs::create_dir_all(&exports_dir).expect("mkdir exports");
        let target = exports_dir.join("ch-3000.pdf");

        let seed = "林舟推开老宅沉重的木门，雨丝顺着瓦檐滴落在青石板上。屋里的油灯微微晃动，桌案上摊着三年前留下的残页与铜钥匙，窗外远处隐约传来钟声。苏未晞低声提醒他留意墙壁上的刻痕，白砚则蹲下身检查地板缝隙里的灰烬，确认刚才有人匆忙穿过走廊却没有带走信封。";
        let paragraphs: Vec<String> = (1..=26).map(|i| format!("第{i}段：{seed}")).collect();
        let total_chars: usize = paragraphs.iter().map(|p| p.chars().count()).sum();
        assert!(
            total_chars >= 3_000,
            "sample chars too small: {total_chars}"
        );

        let root = repo_root();
        let font = resolve_cjk_font(&root, None).expect("bundled TrueType font");
        let report = export_pdf(&PdfExportRequest {
            project_root: base.clone(),
            target: target.to_string_lossy().to_string(),
            title: "第三章 夜雨老宅".to_string(),
            paragraphs,
            font_path: Some(font),
        })
        .expect("3000-char chapter export must succeed");

        assert!(
            report.bytes_written < 1_500_000,
            "3000 字中文单章 PDF 导出体积必须 < 1.5 MB，实际：{} bytes",
            report.bytes_written
        );
        let sub = report.font_subset.expect("font_subset present");
        assert_eq!(sub.outline_format, "truetype_glyf");
        assert!(sub.subset_applied);
        assert!(sub.bytes_saved > 20_000_000);

        let _ = std::fs::remove_dir_all(&base);
    }

    fn build_valid_minimal_ttf_for_export() -> Vec<u8> {
        fn sfnt_checksum(data: &[u8]) -> u32 {
            let mut sum = 0u32;
            let (chunks, rem) = data.as_chunks::<4>();
            for c in chunks {
                sum = sum.wrapping_add(u32::from_be_bytes(*c));
            }
            if !rem.is_empty() {
                let mut tail = [0u8; 4];
                tail[..rem.len()].copy_from_slice(rem);
                sum = sum.wrapping_add(u32::from_be_bytes(tail));
            }
            sum
        }

        // 构造带合法轮廓 + hhea/hmtx/name/post 的最小 TrueType 字体（16 个字形，其中 1..15 冗余以验证真实子集缩减）
        let simple_box = |pad_bytes: usize| -> Vec<u8> {
            let mut g = Vec::new();
            // numberOfContours=1, xMin=0, yMin=0, xMax=500, yMax=700
            for v in [1i16, 0, 0, 500, 700] {
                g.extend_from_slice(&v.to_be_bytes());
            }
            g.extend_from_slice(&3u16.to_be_bytes()); // endPtsOfContours[0] = 3
            g.extend_from_slice(&(pad_bytes as u16).to_be_bytes()); // instructionLength
            g.resize(g.len() + pad_bytes, 0x00); // 0x00 = SVTCA[y] no-op instructions
                                                 // 4 points: (0,0), (500,0), (500,700), (0,700); flags=0x01 (on-curve) | 0x10/0x20? use 16-bit deltas (flags=0x01)
            g.extend(std::iter::repeat_n(0x01u8, 4));
            // x deltas (i16): 0, +500, 0, -500
            for dx in [0i16, 500, 0, -500] {
                g.extend_from_slice(&dx.to_be_bytes());
            }
            // y deltas (i16): 0, 0, +700, 0
            for dy in [0i16, 0, 700, 0] {
                g.extend_from_slice(&dy.to_be_bytes());
            }
            while g.len() % 4 != 0 {
                g.push(0);
            }
            g
        };

        let mut glyphs = vec![simple_box(0), simple_box(0)]; // gid 0 (.notdef), gid 1 ('A')
        for _ in 2..16 {
            glyphs.push(simple_box(1024));
        }
        let num_glyphs = glyphs.len() as u16;
        let mut glyf = Vec::new();
        let mut offsets = Vec::new();
        for g in &glyphs {
            offsets.push(glyf.len());
            glyf.extend_from_slice(g);
        }
        offsets.push(glyf.len());

        let mut loca = Vec::new();
        for off in &offsets {
            loca.extend_from_slice(&(*off as u32).to_be_bytes());
        }

        let mut head = vec![0u8; 54];
        head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        head[12..16].copy_from_slice(&0x5F0F_3CF5u32.to_be_bytes());
        head[18..20].copy_from_slice(&1000u16.to_be_bytes()); // unitsPerEm
        head[40..42].copy_from_slice(&700i16.to_be_bytes());
        head[50..52].copy_from_slice(&1i16.to_be_bytes()); // long loca

        let mut maxp = vec![0u8; 32];
        maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        maxp[4..6].copy_from_slice(&num_glyphs.to_be_bytes());
        maxp[6..8].copy_from_slice(&4u16.to_be_bytes()); // maxPoints
        maxp[8..10].copy_from_slice(&1u16.to_be_bytes()); // maxContours
        maxp[26..28].copy_from_slice(&1024u16.to_be_bytes()); // maxSizeOfInstructions

        let mut hhea = vec![0u8; 36];
        hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        hhea[4..6].copy_from_slice(&800i16.to_be_bytes()); // ascender
        hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes()); // descender
        hhea[10..12].copy_from_slice(&600u16.to_be_bytes()); // advanceWidthMax
        hhea[34..36].copy_from_slice(&num_glyphs.to_be_bytes()); // numberOfHMetrics

        let mut hmtx = Vec::with_capacity(num_glyphs as usize * 4);
        for _ in 0..num_glyphs {
            hmtx.extend_from_slice(&600u16.to_be_bytes());
            hmtx.extend_from_slice(&0i16.to_be_bytes());
        }

        let mut post = vec![0u8; 32];
        post[0..4].copy_from_slice(&0x0003_0000u32.to_be_bytes());

        // Minimal format 4 cmap mapping U+0041 ('A') -> GID 1 and U+0042 ('B') -> GID 2
        let mut sub_f4 = Vec::new();
        let seg_count = 3u16;
        let seg_x2 = seg_count * 2;
        for w in [4u16, 0, 0, seg_x2, 4, 1, 0] {
            sub_f4.extend_from_slice(&w.to_be_bytes());
        }
        for cp in [0x0041u16, 0x0042, 0xFFFF] {
            sub_f4.extend_from_slice(&cp.to_be_bytes());
        }
        sub_f4.extend_from_slice(&0u16.to_be_bytes());
        for cp in [0x0041u16, 0x0042, 0xFFFF] {
            sub_f4.extend_from_slice(&cp.to_be_bytes());
        }
        for delta in [1i16 - 0x0041, 2i16 - 0x0042, 1i16] {
            sub_f4.extend_from_slice(&delta.to_be_bytes());
        }
        sub_f4.resize(sub_f4.len() + seg_count as usize * 2, 0);
        let f4_len = sub_f4.len() as u16;
        sub_f4[2..4].copy_from_slice(&f4_len.to_be_bytes());

        let mut cmap = Vec::new();
        cmap.extend_from_slice(&0u16.to_be_bytes());
        cmap.extend_from_slice(&1u16.to_be_bytes());
        cmap.extend_from_slice(&3u16.to_be_bytes());
        cmap.extend_from_slice(&1u16.to_be_bytes());
        cmap.extend_from_slice(&12u32.to_be_bytes());
        cmap.extend_from_slice(&sub_f4);

        let mut tables = vec![
            (*b"cmap", cmap),
            (*b"glyf", glyf),
            (*b"head", head),
            (*b"hhea", hhea),
            (*b"hmtx", hmtx),
            (*b"loca", loca),
            (*b"maxp", maxp),
            (*b"post", post),
        ];
        tables.sort_by_key(|t| t.0);
        let num_tables = tables.len() as u16;
        let entry_selector = num_tables.ilog2() as u16;
        let search_range = (1u16 << entry_selector) * 16;
        let range_shift = num_tables * 16 - search_range;
        let mut out = Vec::new();
        out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        for w in [num_tables, search_range, entry_selector, range_shift] {
            out.extend_from_slice(&w.to_be_bytes());
        }
        let dir_base = out.len();
        out.resize(dir_base + tables.len() * 16, 0);
        let mut head_off = 0usize;
        for (idx, (tag, data)) in tables.into_iter().enumerate() {
            let off = out.len();
            if &tag == b"head" {
                head_off = off;
            }
            let csum = sfnt_checksum(&data);
            let len = data.len() as u32;
            out.extend_from_slice(&data);
            while out.len() % 4 != 0 {
                out.push(0);
            }
            let rec = dir_base + idx * 16;
            out[rec..rec + 4].copy_from_slice(&tag);
            out[rec + 4..rec + 8].copy_from_slice(&csum.to_be_bytes());
            out[rec + 8..rec + 12].copy_from_slice(&(off as u32).to_be_bytes());
            out[rec + 12..rec + 16].copy_from_slice(&len.to_be_bytes());
        }
        let adj = 0xB1B0_AFBAu32.wrapping_sub(sfnt_checksum(&out));
        out[head_off + 8..head_off + 12].copy_from_slice(&adj.to_be_bytes());
        out
    }

    #[test]
    fn subset_font_temp_guard_cleans_up_and_ttf_export_leaves_zero_temp_files() {
        let dir = temp_dir("ttf-subset-raii");
        let guard_dir = dir.join("guard");
        let ttf_bytes = build_valid_minimal_ttf_for_export();
        let ttf_path = dir.join("input-test.ttf");
        std::fs::write(&ttf_path, &ttf_bytes).expect("write synthetic ttf");

        // 1) 验证 inspect_or_subset_font_file_with_bytes 产出真实缩小的 Some(subset_bytes)
        let (report, payload) =
            crate::pdf_subset::inspect_or_subset_font_file_with_bytes(&ttf_path, &["A"])
                .expect("subset synthetic ttf");
        assert!(report.subset_applied);
        assert!(report.bytes_saved > 10_000);
        let subset_bytes = payload.expect("expected Some(subset_bytes) for synthetic ttf");
        assert!(!subset_bytes.is_empty());

        // 2) 验证 SubsetFontTempGuard 写入独立临时 .ttf 并于 Drop 时零残留清理
        let leaked_path = {
            let guard = SubsetFontTempGuard::new_in(&guard_dir, &subset_bytes)
                .expect("create subset temp guard");
            assert!(guard.path.is_file());
            assert_eq!(guard.path.extension().and_then(|s| s.to_str()), Some("ttf"));
            guard.path.clone()
        };
        assert!(
            !leaked_path.exists(),
            "SubsetFontTempGuard dropped without removing {}",
            leaked_path.display()
        );

        // 3) 若 pdfium 可用，验证真实 export_pdf 消费 .ttf 子集（或诚实回退）后本线程临时 .ttf 零残留
        if pdfium_available() {
            let prefix = subset_temp_thread_prefix();
            let before_count = std::fs::read_dir(std::env::temp_dir())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
                .count();
            let target = dir.join("exports").join("ttf-export.pdf");
            let pdf_report = export_pdf(&PdfExportRequest {
                project_root: dir.clone(),
                target: target.to_string_lossy().to_string(),
                title: "A".to_string(),
                paragraphs: vec!["A".to_string()],
                font_path: Some(ttf_path.clone()),
            })
            .expect("export_pdf with synthetic ttf must succeed");
            assert!(pdf_report.bytes_written > 0);
            let sub = pdf_report.font_subset.expect("font_subset present");
            assert_eq!(sub.outline_format, "truetype_glyf");
            assert!(
                sub.subset_applied,
                "expected subset_applied=true for valid synthetic ttf, got fallback: {:?}",
                sub.fallback_reason
            );
            assert!(sub.bytes_saved > 10_000);
            let after_count = std::fs::read_dir(std::env::temp_dir())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
                .count();
            assert_eq!(
                after_count, before_count,
                "export_pdf left temporary .ttf files behind"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn def_w2_009_canonicalize_prefix_and_is_project_root_fail_closed() {
        let base =
            std::env::temp_dir().join(format!("niko-def-w2-009-pdf-{}", uuid::Uuid::new_v4()));
        let real_proj = base.join("real_proj");
        std::fs::create_dir_all(real_proj.join(".novel")).unwrap();
        std::fs::write(real_proj.join(".novel").join("status.json"), "{}").unwrap();
        assert!(is_project_root_dir(&real_proj).unwrap());

        let empty_dir = base.join("empty");
        std::fs::create_dir_all(&empty_dir).unwrap();
        assert!(!is_project_root_dir(&empty_dir).unwrap());

        let prefix = canonicalize_existing_prefix(&empty_dir.join("future").join("out.pdf"))
            .expect("existing ancestor canonicalizes");
        assert!(prefix.is_some());

        #[cfg(windows)]
        {
            let link_proj = base.join("link_proj");
            let outside_novel = base.join("outside_novel");
            std::fs::create_dir_all(&link_proj).unwrap();
            std::fs::create_dir_all(&outside_novel).unwrap();
            std::fs::write(outside_novel.join("status.json"), "{}").unwrap();
            let link_novel = link_proj.join(".novel");
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link_novel)
                .arg(&outside_novel)
                .status()
                .expect("spawn mklink /J");
            assert!(status.success());
            assert!(
                is_project_root_dir(&link_proj).is_err(),
                "symlinked .novel must fail closed in is_project_root_dir"
            );
            let _ = std::fs::remove_dir(&link_novel);
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_cjk_font_prefers_ttf_for_subsetting_before_otf_fallback() {
        let base = std::env::temp_dir().join(format!("nb-pdf-font-pref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let fonts_dir = base.join(FONT_ASSET_DIR);
        std::fs::create_dir_all(&fonts_dir).unwrap();
        let otf_path = fonts_dir.join(CJK_FONT_FILE);
        std::fs::write(&otf_path, b"OTTO").unwrap();

        let only_otf = resolve_cjk_font(&base, None).expect("falls back to otf");
        assert_eq!(only_otf, otf_path);

        let ttf_path = fonts_dir.join(CJK_FONT_TTF_FILE);
        std::fs::write(&ttf_path, b"\x00\x01\x00\x00").unwrap();
        let prefers_ttf = resolve_cjk_font(&base, None).expect("prefers ttf when present");
        assert_eq!(prefers_ttf, ttf_path);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pdf_export_error_display_and_subset_fallback_helpers_cover_all_branches() {
        assert!(PdfExportError::Io("disk full".into())
            .to_string()
            .contains("PDF_EXPORT_IO: disk full"));
        assert!(PdfExportError::Render("bad glyph".into())
            .to_string()
            .contains("PDF_EXPORT_RENDER: bad glyph"));
        assert!(PdfExportError::FontMissing("no font".into())
            .to_string()
            .contains("PDF_EXPORT_FONT_MISSING: no font"));

        let mut report = crate::pdf_subset::PdfFontSubsetReport {
            outline_format: "truetype".into(),
            subset_applied: true,
            original_bytes: 1000,
            subset_bytes: 200,
            bytes_saved: 800,
            reduction_ratio: 0.8,
            unique_codepoints: 10,
            mapped_glyphs: 10,
            retained_glyphs: 11,
            total_glyphs: 500,
            fallback_reason: None,
        };
        demote_font_subset_report(&mut report, "simulated fallback".into());
        assert!(!report.subset_applied);
        assert_eq!(report.subset_bytes, 1000);
        assert_eq!(report.bytes_saved, 0);
        assert_eq!(report.retained_glyphs, 500);
        assert_eq!(
            report.fallback_reason.as_deref(),
            Some("simulated fallback")
        );

        let dir = temp_dir("subset-helpers");
        // 1) 缺失字体文件走 inspect Err 分支
        let (rep_missing, guard_missing) = prepare_subset_font(&dir.join("missing.ttf"), &["测试"]);
        assert!(rep_missing.is_none());
        assert!(guard_missing.is_none());

        // 2) 非 TrueType 最小 CFF/OTTO 文件走 None 分支（跳过子集化）
        let otf_stub = dir.join("stub.otf");
        let mut otf_bytes = vec![0u8; 64];
        otf_bytes[0..4].copy_from_slice(b"OTTO");
        std::fs::write(&otf_stub, &otf_bytes).expect("write otf stub");
        let (rep_otf, guard_otf) = prepare_subset_font(&otf_stub, &["测试"]);
        assert!(guard_otf.is_none());
        if let Some(r) = rep_otf {
            assert!(!r.subset_applied);
        }

        // 3) SubsetFontTempGuard::new_in 在父路径被普通文件占据时返回错误，正常目录创建并在 drop 时自动清理
        let file_as_dir = dir.join("file-blocks-dir");
        std::fs::write(&file_as_dir, b"x").expect("write blocking file");
        assert!(SubsetFontTempGuard::new_in(&file_as_dir, b"abc").is_err());
        let created_path = {
            let guard = SubsetFontTempGuard::new_in(&dir, b"ttf-bytes").expect("create guard");
            assert!(guard.path.exists());
            guard.path.clone()
        };
        assert!(!created_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
