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

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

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
                let mut base = match std::fs::canonicalize(cur) {
                    Ok(p) => p,
                    Err(e) => {
                        return Err(format!(
                            "failed to canonicalize existing prefix '{}': {e}",
                            cur.display()
                        ));
                    }
                };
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
    let mut novel_is_dir = false;
    match std::fs::symlink_metadata(&novel_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "refusing to trust symlinked project marker '{}'",
                    novel_dir.display()
                ));
            }
            novel_is_dir = meta.is_dir();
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
            Ok(novel_is_dir || meta.is_file())
        }
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                || e.kind() == std::io::ErrorKind::NotADirectory =>
        {
            Ok(novel_is_dir)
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

/// 解析内嵌字体：显式覆盖 → 项目资产（优先 `.ttf` 真子集化，回退 `.otf`）→ Tauri 资源目录 → 可执行文件旁的资产。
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
    if let Some(resource_dir) = crate::commands::fs::RESOURCE_DIR_HINT.get() {
        for font_name in font_names {
            candidates.push(resource_dir.join("assets").join("fonts").join(font_name));
            candidates.push(resource_dir.join("fonts").join(font_name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for font_name in font_names {
                candidates.push(dir.join("assets").join("fonts").join(font_name));
                candidates.push(dir.join("fonts").join(font_name));
                candidates.push(
                    dir.join("resources")
                        .join("assets")
                        .join("fonts")
                        .join(font_name),
                );
                candidates.push(dir.join("resources").join("fonts").join(font_name));
                #[cfg(target_os = "macos")]
                {
                    candidates.push(
                        dir.join("..")
                            .join("Resources")
                            .join("assets")
                            .join("fonts")
                            .join(font_name),
                    );
                    candidates.push(
                        dir.join("..")
                            .join("Resources")
                            .join("fonts")
                            .join(font_name),
                    );
                }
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
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_fmt(format_args!(
            "embedded font {CJK_FONT_TTF_FILE} or {CJK_FONT_FILE} not found under {FONT_ASSET_DIR}"
        ))
        .map_err(PdfExportError::FontMissing)
}

/// 每行可容纳的字符数（中文按全宽计）。确定性、无外部依赖。
fn chars_per_line(font_size: f32, page_width_pt: f32) -> usize {
    let usable = (page_width_pt - PAGE_MARGIN_PT * 2.0).max(font_size);
    // 全宽字符约占一个字号宽度。
    (usable / font_size).floor().max(1.0) as usize
}

/// 估算单个字符的视觉宽度（以 `1.0 em = 100` 单位计，避免浮点累积误差）：
/// - ASCII / 半角 / 拉丁扩展字符按 `0.55 em`（55）计；
/// - 组合附加符（Combining Diacritical Marks）按 `0` 计；
/// - CJK / 全角标点 / 全角空格（`\u{3000}`）及其他宽字符按 `1.00 em`（100）计。
fn char_visual_width_em_x100(ch: char) -> usize {
    let cp = ch as u32;
    if ch.is_ascii()
        || (0x0080..=0x024F).contains(&cp)
        || (0xFF61..=0xFFDC).contains(&cp)
        || (0xFFE8..=0xFFEE).contains(&cp)
    {
        55
    } else if (0x0300..=0x036F).contains(&cp) {
        0
    } else {
        100
    }
}

/// 按视觉宽度折行（`width` 为每行全角 `1.0 em` 预算）：
/// - CJK / 全角按 `1.00 em` 计，ASCII / 半角按 `0.55 em` 计，避免纯英文半行早折或超边距溢出；
/// - 英文词超界时尽量在当前行最后一个 ASCII 空格处断行，保留完整单词；超长无空格词安全硬折。
fn wrap_paragraph(paragraph: &str, width: usize) -> Vec<String> {
    if paragraph.is_empty() {
        return vec![String::new()];
    }
    // #137.4e: 先按显式换行符分段，避免含 `\n` 的段落被粘连成同一行。
    let normalized = paragraph.replace("\r\n", "\n").replace('\r', "\n");
    if normalized.contains('\n') {
        let mut out = Vec::new();
        for segment in normalized.split('\n') {
            out.extend(wrap_single_line(segment, width));
        }
        return out;
    }
    wrap_single_line(&normalized, width)
}

fn wrap_single_line(paragraph: &str, width: usize) -> Vec<String> {
    if paragraph.is_empty() {
        return vec![String::new()];
    }
    let budget = width.max(1).saturating_mul(100);
    let mut lines: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_width = 0usize;

    for ch in paragraph.chars() {
        let w = char_visual_width_em_x100(ch);
        if !cur.is_empty() && cur_width.saturating_add(w) > budget {
            if ch.is_ascii_alphanumeric() {
                if let Some(space_idx) = cur.rfind(' ') {
                    let before_space = &cur[..space_idx];
                    let after_space = &cur[space_idx + 1..];
                    if !before_space.trim().is_empty() && !after_space.is_empty() {
                        let carried = after_space.to_string();
                        cur.truncate(space_idx);
                        lines.push(std::mem::take(&mut cur));
                        cur = carried;
                        cur_width = cur.chars().map(char_visual_width_em_x100).sum();
                    }
                }
            }
            if !cur.is_empty() && cur_width.saturating_add(w) > budget {
                lines.push(std::mem::take(&mut cur));
                cur_width = 0;
                if ch == ' ' {
                    continue;
                }
            }
        }
        cur.push(ch);
        cur_width = cur_width.saturating_add(w);
    }
    if !cur.is_empty() {
        lines.push(cur);
    }
    lines
}

/// #137.4e: Windows 下对临时 PDF 原子替换增加短退避重试（处理杀软/预览器短暂句柄占用 5/32/33）。
fn rename_pdf_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(not(windows))]
    {
        std::fs::rename(from, to)
    }
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: [u64; 4] = [20, 40, 80, 160];
        let mut last_err = match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => e,
        };
        for delay_ms in RETRY_DELAYS_MS {
            let retryable = last_err.kind() == std::io::ErrorKind::PermissionDenied
                || matches!(last_err.raw_os_error(), Some(5 | 32 | 33));
            if !retryable {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            match std::fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }
}

struct PdfTempGuard {
    path: PathBuf,
    armed: bool,
}

type TempFileWriter<'a> = &'a mut dyn FnMut(&mut std::fs::File) -> std::io::Result<()>;

#[allow(clippy::too_many_arguments)]
fn allocate_unique_temp_file_with(
    dir: &Path,
    max_attempts: usize,
    next_name: &mut dyn FnMut() -> String,
    exhausted_msg: &str,
    create_err_prefix: Option<&str>,
    write_fn: Option<TempFileWriter<'_>>,
    write_err_prefix: &str,
) -> Result<PathBuf, String> {
    let mut write_fn = write_fn;
    for _ in 0..max_attempts {
        let tmp = dir.join(next_name());
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(mut file) => {
                if let Some(writer) = write_fn.take() {
                    if let Err(e) = writer(&mut file) {
                        drop(file);
                        let _ = std::fs::remove_file(&tmp);
                        return Err(format!("{write_err_prefix}: {e}"));
                    }
                }
                drop(file);
                return Ok(tmp);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(match create_err_prefix {
                    Some(prefix) => format!("{prefix}: {e}"),
                    None => e.to_string(),
                });
            }
        }
    }
    Err(exhausted_msg.to_string())
}

impl PdfTempGuard {
    fn new(target: &Path) -> Result<Self, PdfExportError> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        if let Err(e) = std::fs::create_dir_all(parent) {
            return Err(PdfExportError::Io(e.to_string()));
        }
        // 立即关闭句柄以防 Windows 占用冲突，由 pdfium 覆写该唯一临时文件
        let tmp = allocate_unique_temp_file_with(
            parent,
            1024,
            &mut || {
                let seq = SEQ.fetch_add(1, Ordering::Relaxed);
                format!(".nb-pdf-{}-{seq}.tmp", std::process::id())
            },
            "failed to allocate unique temporary pdf file",
            None,
            None,
            "",
        )
        .map_err(PdfExportError::Io)?;
        Ok(Self {
            path: tmp,
            armed: true,
        })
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
        std::fs::create_dir_all(dir).ctx("create subset temp dir")?;
        let prefix = subset_temp_thread_prefix();
        let mut write_bytes =
            |file: &mut std::fs::File| file.write_all(bytes).and_then(|_| file.flush());
        let tmp = allocate_unique_temp_file_with(
            dir,
            1024,
            &mut || {
                let seq = FONT_SEQ.fetch_add(1, Ordering::Relaxed);
                format!("{prefix}{seq}.ttf")
            },
            "failed to allocate unique temporary subset font file",
            Some("create subset temp font"),
            Some(&mut write_bytes),
            "write subset temp font",
        )?;
        Ok(Self { path: tmp })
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

fn prepare_subset_font_in(
    font_path: &Path,
    text_slices: &[&str],
    temp_dir: &Path,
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
        Some(bytes) => match SubsetFontTempGuard::new_in(temp_dir, &bytes) {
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

fn prepare_subset_font(
    font_path: &Path,
    text_slices: &[&str],
) -> (
    Option<crate::pdf_subset::PdfFontSubsetReport>,
    Option<SubsetFontTempGuard>,
) {
    prepare_subset_font_in(font_path, text_slices, &std::env::temp_dir())
}

/// 按文件魔数（回退扩展名）区分 TrueType（`\x00\x01\x00\x00` / `true` / `.ttf` / `.ttc`）
/// 与 CFF/Type1（`OTTO` / `.otf`），避免对 TrueType 字体误调 `load_type1_from_file`。
fn is_truetype_font_file(path: &Path) -> bool {
    use std::io::Read;
    if let Ok(mut file) = std::fs::File::open(path) {
        let mut magic = [0u8; 4];
        if file.read_exact(&mut magic).is_ok() {
            match &magic {
                b"\x00\x01\x00\x00" | b"true" => return true,
                b"OTTO" => return false,
                _ => {}
            }
        }
    }
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ttf") || ext.eq_ignore_ascii_case("ttc"))
}

fn load_font_into_document(
    document: &mut pdfium_render::prelude::PdfDocument<'_>,
    path: &Path,
) -> Result<pdfium_render::prelude::PdfFontToken, pdfium_render::prelude::PdfiumError> {
    if is_truetype_font_file(path) {
        document.fonts_mut().load_true_type_from_file(path, true)
    } else {
        document.fonts_mut().load_type1_from_file(path, true)
    }
}

fn load_export_font(
    document: &mut pdfium_render::prelude::PdfDocument<'_>,
    font_path: &Path,
    subset_guard: &mut Option<SubsetFontTempGuard>,
    font_subset: &mut Option<crate::pdf_subset::PdfFontSubsetReport>,
) -> Result<pdfium_render::prelude::PdfFontToken, PdfExportError> {
    if let Some(guard) = subset_guard.as_ref() {
        match load_font_into_document(document, &guard.path) {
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
    match load_font_into_document(document, font_path) {
        Ok(token) => Ok(token),
        Err(e) => Err(PdfExportError::Render(format!("load font failed: {e}"))),
    }
}

fn insert_pdf_text_line<'p>(
    document: &pdfium_render::prelude::PdfDocument<'p>,
    page: &mut pdfium_render::prelude::PdfPage<'p>,
    line: String,
    font_token: pdfium_render::prelude::PdfFontToken,
    font_size: f32,
    cursor_y: f32,
    index: usize,
) -> Result<(), PdfExportError> {
    use pdfium_render::prelude::*;
    let mut object = PdfPageTextObject::new(document, line, font_token, PdfPoints::new(font_size))
        .map_err(|e| PdfExportError::Render(format!("text object failed: {e}")))?;
    object
        .translate(PdfPoints::new(PAGE_MARGIN_PT), PdfPoints::new(cursor_y))
        .map_err(|e| PdfExportError::Render(format!("place text failed: {e}")))?;
    page.objects_mut()
        .insert_object_at_index(index, PdfPageObject::Text(object))
        .map_err(|e| PdfExportError::Render(format!("insert object failed: {e}")))?;
    Ok(())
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
        let mut document = match pdfium.create_new_pdf() {
            Ok(doc) => doc,
            Err(e) => return Err(PdfExportError::Render(e.to_string())),
        };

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
        let mut page = match document
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::a4())
        {
            Ok(p) => p,
            Err(e) => return Err(PdfExportError::Render(e.to_string())),
        };
        pages += 1;

        let mut index = 0usize;
        // #137.4e: 渲染非空 `request.title`（保持 1.5x 统一行距基线节律）。
        let title_trimmed = request.title.trim();
        if !title_trimmed.is_empty() {
            for line in wrap_paragraph(title_trimmed, width) {
                insert_pdf_text_line(
                    &document, &mut page, line, font_token, font_size, cursor_y, index,
                )?;
                index += 1;
                cursor_y -= line_height;
            }
        }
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
                insert_pdf_text_line(
                    &document, &mut page, line, font_token, font_size, cursor_y, index,
                )?;
                index += 1;
                cursor_y -= line_height;
            }
            // 段间空一行，仍按 1.5 行距计。
            cursor_y -= line_height;
        }

        if let Err(e) = document.save_to_file(&temp_guard.path) {
            return Err(PdfExportError::Render(format!("save failed: {e}")));
        }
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
        if let Err(e) = rename_pdf_with_retry(&temp_guard.path, &target) {
            return Err(PdfExportError::Io(format!("atomic replace failed: {e}")));
        }
        temp_guard.disarm();
        match std::fs::metadata(&target) {
            Ok(m) => m.len(),
            Err(e) => return Err(PdfExportError::Io(e.to_string())),
        }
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
            .ctx_str()?;
            crate::fs_scope::assert_path(&safe_target, crate::fs_scope::Access::Write)?;

            crate::panic_guard::run_guarded_blocking("export_pdf", move || {
                let request = PdfExportRequest {
                    project_root: PathBuf::from(&project_path),
                    target: safe_target.to_string_lossy().to_string(),
                    title,
                    paragraphs,
                    font_path: None,
                };
                super::export_pdf(&request).ctx_str()
            })
            .await
        })
        .await
    }
}

#[cfg(test)]
#[path = "pdf_export_tests.rs"]
mod pdf_export_tests;

#[cfg(test)]
#[path = "pdf_export_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "pdf_export_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "pdf_export_w3c5_tests.rs"]
mod w3c5_tests;

#[cfg(test)]
mod issue192_tests {
    use super::*;

    #[test]
    fn truetype_detector_checks_magic_bytes_then_extension() {
        let dir = std::env::temp_dir().join(format!(
            "nb-pdf-font-magic-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");

        let ttf_magic = dir.join("renamed.otf");
        std::fs::write(&ttf_magic, b"\x00\x01\x00\x00rest").expect("write ttf magic");
        assert!(is_truetype_font_file(&ttf_magic));

        let apple_ttf = dir.join("apple.bin");
        std::fs::write(&apple_ttf, b"true1234").expect("write apple ttf");
        assert!(is_truetype_font_file(&apple_ttf));

        let otf_magic = dir.join("renamed.ttf");
        std::fs::write(&otf_magic, b"OTTO1234").expect("write otf magic");
        assert!(!is_truetype_font_file(&otf_magic));

        assert!(is_truetype_font_file(&dir.join("missing.ttf")));
        assert!(!is_truetype_font_file(&dir.join("missing.otf")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wrap_paragraph_respects_cjk_and_ascii_visual_widths_and_preserves_indent() {
        assert_eq!(
            wrap_paragraph("中文字符测试内容", 4),
            vec!["中文字符", "测试内容"]
        );
        // ASCII 按 0.55 em 计：预算 4 em（400）可容 7 个 ASCII 字符（385 <= 400），不再半行早折。
        assert_eq!(wrap_paragraph("abcdefghij", 4), vec!["abcdefg", "hij"]);
        // 英文空格处尽量完整断词。
        assert_eq!(
            wrap_paragraph("hello world test", 6),
            vec!["hello", "world test"]
        );
        // 保留中文段首全角空格缩进（\u{3000}\u{3000} = 2 em），并与 ASCII 混排不超右边界。
        let mixed = wrap_paragraph("\u{3000}\u{3000}林舟打开APIv2文档", 6);
        assert!(mixed[0].starts_with("\u{3000}\u{3000}"));
        for line in &mixed {
            let line_width: usize = line.chars().map(char_visual_width_em_x100).sum();
            assert!(
                line_width <= 600,
                "line overflowed budget: {line} ({line_width})"
            );
        }
    }
}
