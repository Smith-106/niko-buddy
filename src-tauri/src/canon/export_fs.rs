// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! canon 导出底层文件原语层——M4-1 自 `export.rs` 增量剥离（S4 单轮收敛，fs_archive 模式）。
//!
//! 收容：zip 布局/项目相对路径常量（[`STATUS_PREFIX`] 等三前缀 + [`STATUS_REL`]
//! 等三相对路径）、小工具（[`hex`] / [`now_stamp`] / [`unique_suffix`] /
//! [`sanitize_reason`] / [`to_zip_path`] / [`normalize_pass`] / [`err_ctx`]）、
//! 组件枚举（[`ComponentRoots`] / [`enumerate_dir`] / [`enumerate_entries`]）、
//! 流式哈希（[`copy_and_hash`] / [`hash_file`] /
//! [`compute_content_digest_from_disk`] / [`stream_file_sha256`]）、zip 选项/路径
//! （[`base_opts`] / [`sidecar_path`]）与解包读原语/路径安全
//! （[`read_entry_bytes`] / [`map_zip_read_err`] / [`staged_roots`] /
//! [`safe_staging_target`]）——全部确定性文件/zip 纯逻辑，零 Tauri。
//! `export.rs` 经 `pub(crate) use` 回引，外部 import 面零变化
//! （外部引用留守原文件：4 个 Tauri 命令、`Canon*` IPC 类型、`FORMAT_VERSION` /
//! `MANIFEST_KIND`、`write_checksum_sidecar` / `parse_sidecar_checksum`、
//! `pack_project` / `stage_verified_archive` / `swap_directory` 与业务入口）。

use std::fs;
use std::io::Read;
#[cfg(test)]
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};
use walkdir::WalkDir;
use zip::result::ZipError;
use zip::write::SimpleFileOptions;
#[cfg(test)]
use zip::ZipWriter;
use zip::{CompressionMethod, ZipArchive};

use crate::err_ctx::ResultCtxExt;

// ──────────────────────────────────────────────────────────────────────────
// 路径常量（随本层一起剥离；`export.rs` 回引后继续使用）
// ──────────────────────────────────────────────────────────────────────────

/// status.json 在 zip 内的前缀。
pub(crate) const STATUS_PREFIX: &str = "status/";
/// 草稿目录在 zip 内的前缀（映射 `{project}/.novel/drafts`）。
pub(crate) const DRAFTS_PREFIX: &str = "drafts/";
/// Canon LanceDB 快照在 zip 内的前缀（映射 `{project}/.niko-buddy/lancedb`）。
pub(crate) const LANCEDB_PREFIX: &str = "canon-lancedb/";
/// 知识库/正文目录在 zip 内的前缀（优先 `{project}/QM`，仅 QM 不存在时回退 `{project}/wiki`）。
pub(crate) const WIKI_PREFIX: &str = "wiki/";
/// 时光机快照目录在 zip 内的前缀（映射 `{project}/.novel/snapshots`）。
pub(crate) const SNAPSHOTS_PREFIX: &str = "snapshots/";
/// 章节草稿箱目录在 zip 内的前缀（映射 `{project}/.qm-drafts`）。
pub(crate) const QM_DRAFTS_PREFIX: &str = "qm-drafts/";
/// 顶层白名单书魂文档在 zip 内的前缀（仅允许 `soul.md` / `schema.md` / `purpose.md`）。
pub(crate) const ROOT_DOCS_PREFIX: &str = "root-docs/";
/// `.novel/` 配置与账本文件在 zip 内的前缀（排除 `status.json`、`drafts/`、`snapshots/` 与运行态目录）。
pub(crate) const NOVEL_CONFIGS_PREFIX: &str = "novel-configs/";
/// `.niko-buddy/` 配置文件在 zip 内的前缀（排除 `lancedb/`、`owner.json`、`project.json` 与可重建缓存目录）。
pub(crate) const NIKO_BUDDY_CONFIGS_PREFIX: &str = "niko-buddy-configs/";

/// 会话状态唯一真源（HARD-1）：`.novel/status.json`。
pub(crate) const STATUS_REL: &str = ".novel/status.json";
/// `.novel` 状态与账本根目录。
pub(crate) const NOVEL_DIR_REL: &str = ".novel";
/// `.niko-buddy` 项目配置根目录。
pub(crate) const NIKO_BUDDY_DIR_REL: &str = ".niko-buddy";
/// 草稿工件目录。
pub(crate) const DRAFTS_REL: &str = ".novel/drafts";
/// Canon LanceDB 库目录（与 `canon::store::db_path` 同源）。
pub(crate) const LANCEDB_REL: &str = ".niko-buddy/lancedb";
/// 主知识库/正文真源目录（BLOCKING-1：`QM/` 优先于 `wiki/`）。
pub(crate) const QM_REL: &str = "QM";
/// 历史兼容知识库目录（仅 `QM/` 不存在时回退）。
pub(crate) const LEGACY_WIKI_REL: &str = "wiki";
/// 时光机快照目录。
pub(crate) const SNAPSHOTS_REL: &str = ".novel/snapshots";
/// 章节草稿箱目录。
pub(crate) const QM_DRAFTS_REL: &str = ".qm-drafts";
/// 顶层书魂文档白名单（固定 3 文件，导出与恢复严格白名单校验）。
pub(crate) const ROOT_DOC_WHITELIST: [&str; 3] = ["soul.md", "schema.md", "purpose.md"];

/// 配置/账本组件允许的文件扩展名白名单。
const CONFIG_ALLOWED_EXTENSIONS: [&str; 6] = ["json", "jsonl", "md", "yaml", "yml", "txt"];
/// `.novel/` 下由其他组件或运行态独占、禁止纳入 `novel-configs/` 的顶层子目录。
const NOVEL_CONFIG_EXCLUDED_TOP_DIRS: &[&str] = &[
    "drafts",
    "snapshots",
    "lancedb",
    "backups",
    "backup",
    "audit",
    "metrics",
    "staging",
    "wal",
    "cache",
    ".cache",
    "tmp",
    "temp",
    "logs",
    "capability-traces",
    "resolutions",
    ".git",
];
/// `.novel/` 下由其他组件独占的顶层文件。
const NOVEL_CONFIG_EXCLUDED_TOP_FILES: &[&str] = &["status.json"];
/// `.niko-buddy/` 下由其他组件或运行态缓存独占、禁止纳入 `niko-buddy-configs/` 的顶层子目录。
const NIKO_BUDDY_CONFIG_EXCLUDED_TOP_DIRS: &[&str] = &[
    "lancedb",
    "backups",
    "chapter-backups",
    "preset-backups",
    "page-history",
    "audit",
    "metrics",
    "staging",
    "wal",
    "cache",
    ".cache",
    "tmp",
    "temp",
    "logs",
    "ingest-cache",
    ".git",
];
/// `.niko-buddy/` 下机器本地锁/身份/可重建缓存文件。
const NIKO_BUDDY_CONFIG_EXCLUDED_TOP_FILES: &[&str] = &[
    "owner.json",
    "project.json",
    "fts-index.json",
    "vector-fingerprints.json",
    "image-caption-cache.json",
];

/// 单项目备份取消哨兵错误信息（跨 Track 2C/2E 契约）。
pub(crate) const BACKUP_CANCELLED_ERR: &str = "备份已取消";

// ──────────────────────────────────────────────────────────────────────────
// M2-04：zip 解压安全上限（防 zip 炸弹 / 伪造头尺寸 / 超多条目耗尽内存）
// ──────────────────────────────────────────────────────────────────────────

/// manifest.json 条目最大解压字节数（1 MiB）。
pub(crate) const MAX_MANIFEST_ENTRY_BYTES: u64 = 1024 * 1024;
/// 单个数据条目最大解压字节数（256 MiB）。
pub(crate) const MAX_ENTRY_UNCOMPRESSED_BYTES: u64 = 256 * 1024 * 1024;
/// 单次恢复/校验累计最大解压字节数（1 GiB）。
pub(crate) const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;
/// 单个备份 zip 允许的最大条目总数。
pub(crate) const MAX_ARCHIVE_ENTRIES: usize = 65_536;

/// 打包导出安全上限（供 `export.rs` 生产路径与限额测试注入共用）。
#[derive(Clone, Copy)]
pub(super) struct PackLimits {
    pub(super) max_entries: usize,
    pub(super) max_entry_bytes: u64,
    pub(super) max_total_bytes: u64,
}

impl PackLimits {
    pub(super) const fn standard() -> Self {
        Self {
            max_entries: crate::commands::backup::MAX_BACKUP_ENTRIES,
            max_entry_bytes: crate::commands::backup::MAX_BACKUP_ENTRY_BYTES,
            max_total_bytes: crate::commands::backup::MAX_BACKUP_TOTAL_BYTES,
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────
// 小工具
// ──────────────────────────────────────────────────────────────────────────

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 本地时间戳（文件名安全）：`YYYYMMDD-HHMMSS`。
pub(crate) fn now_stamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

/// 高精度唯一后缀（时间戳 + 9 位补零纳秒 + 4 位补零进程内单调序列），消除 Windows 低时钟分辨率并发碰撞并保持字典序单调递增。
pub(crate) fn unique_suffix() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{:09}-{:04}", now_stamp(), nanos, seq)
}

/// 归一化 reason 为文件名安全段：非 [a-zA-Z0-9_-] 一律替换为 '-'。
pub(crate) fn sanitize_reason(reason: &str) -> String {
    let cleaned: String = reason
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "unspecified".into()
    } else {
        trimmed
    }
}

/// 规范化为 zip 内正斜杠路径。
pub(crate) fn to_zip_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

pub(crate) fn normalize_pass(passphrase: &Option<String>) -> Option<String> {
    match passphrase {
        Some(p) if !p.trim().is_empty() => Some(p.clone()),
        _ => None,
    }
}

pub(crate) fn err_ctx(prefix: &str, e: impl std::fmt::Display) -> String {
    format!("{prefix}: {e}")
}

// ──────────────────────────────────────────────────────────────────────────
// 组件枚举（pack 与 verify 共用同一套顺序，保证 content digest 逐字节一致）
// ──────────────────────────────────────────────────────────────────────────

/// 严格（fail-closed）判定路径是否为符号链接或 Windows 名称代理重解析点（统一委托 `agent_gate_policy`）。
pub(crate) fn check_symlink_or_reparse_point(path: &Path) -> Result<bool, String> {
    crate::agent_gate_policy::check_symlink_or_reparse_point(path)
}

/// 校验 `root` 及 `root -> target` 链路中全部已存在祖先与目标本体均不含符号链接或 Windows 重解析点。
pub(crate) fn assert_no_symlink_in_ancestors(root: &Path, target: &Path) -> Result<(), String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, target)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EntryProbe {
    Missing,
    Symlink,
    File,
    Dir,
    Other,
}

pub(super) fn probe_entry(path: &Path) -> Result<EntryProbe, String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    match fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                Ok(EntryProbe::Symlink)
            } else if meta.is_file() {
                Ok(EntryProbe::File)
            } else if meta.is_dir() {
                Ok(EntryProbe::Dir)
            } else {
                Ok(EntryProbe::Other)
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(EntryProbe::Missing),
        Err(e) => Err(format!(
            "检查备份路径 '{}' 元数据失败: {e}",
            normalized.display()
        )),
    }
}

fn has_allowed_config_extension(rel_zip_path: &str) -> bool {
    Path::new(rel_zip_path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            let lower = ext.to_ascii_lowercase();
            CONFIG_ALLOWED_EXTENSIONS.contains(&lower.as_str())
        })
}

fn is_excluded_config_segment(seg: &str) -> bool {
    let lower = seg.to_ascii_lowercase();
    let trimmed = lower.trim_end_matches(['.', ' ']);
    trimmed == ".git"
        || lower == "backups"
        || lower == ".cache"
        || lower == "cache"
        || lower == "__pycache__"
        || lower.starts_with(".t34c-")
        || lower.starts_with(".nb-")
}

fn is_allowed_config_rel_path(
    rel_zip_path: &str,
    excluded_top_dirs: &[&str],
    excluded_top_files: &[&str],
) -> bool {
    if rel_zip_path.is_empty() || rel_zip_path.starts_with('/') || rel_zip_path.ends_with('/') {
        return false;
    }
    let segments: Vec<&str> = rel_zip_path.split('/').collect();
    if segments
        .iter()
        .any(|s| s.is_empty() || is_excluded_config_segment(s))
    {
        return false;
    }
    let first_lower = segments[0].to_ascii_lowercase();
    if segments.len() == 1 {
        if excluded_top_files.contains(&first_lower.as_str()) {
            return false;
        }
    } else if excluded_top_dirs.contains(&first_lower.as_str()) {
        return false;
    }
    has_allowed_config_extension(rel_zip_path)
}

pub(super) fn is_allowed_novel_config_rel(rel_zip_path: &str) -> bool {
    is_allowed_config_rel_path(
        rel_zip_path,
        NOVEL_CONFIG_EXCLUDED_TOP_DIRS,
        NOVEL_CONFIG_EXCLUDED_TOP_FILES,
    )
}

pub(super) fn is_allowed_niko_buddy_config_rel(rel_zip_path: &str) -> bool {
    is_allowed_config_rel_path(
        rel_zip_path,
        NIKO_BUDDY_CONFIG_EXCLUDED_TOP_DIRS,
        NIKO_BUDDY_CONFIG_EXCLUDED_TOP_FILES,
    )
}

fn collect_filtered_config_files(
    root: &Path,
    excluded_top_dirs: &'static [&'static str],
    excluded_top_files: &'static [&'static str],
) -> Result<Vec<(String, PathBuf)>, String> {
    match fs::symlink_metadata(root) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                || !meta.is_dir()
            {
                return Ok(Vec::new());
            }
        }
        // 兼容单元测试向 `from_project_with_probe` 注入虚拟不存在路径。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!(
                "检查配置目录 '{}' 失败，已中止以避免截断归档: {e}",
                root.display()
            ));
        }
    }
    let inspect_err = std::rc::Rc::new(std::cell::RefCell::new(None::<String>));
    let inspect_err_cb = std::rc::Rc::clone(&inspect_err);
    let mut out: Vec<(String, PathBuf)> = Vec::new();
    for entry_res in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(move |entry| {
            if inspect_err_cb.borrow().is_some() {
                return false;
            }
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_symlink() {
                return false;
            }
            match check_symlink_or_reparse_point(entry.path()) {
                Ok(true) => return false,
                Ok(false) => {}
                Err(err) => {
                    *inspect_err_cb.borrow_mut() = Some(err);
                    return false;
                }
            }
            let name = entry.file_name().to_string_lossy();
            if is_excluded_config_segment(&name) {
                return false;
            }
            let lower = name.to_ascii_lowercase();
            if entry.depth() == 1 {
                if entry.file_type().is_dir() && excluded_top_dirs.contains(&lower.as_str()) {
                    return false;
                }
                if entry.file_type().is_file() && excluded_top_files.contains(&lower.as_str()) {
                    return false;
                }
            }
            true
        })
    {
        if let Some(err) = inspect_err.borrow_mut().take() {
            return Err(format!(
                "检查配置目录 '{}' 条目失败，已中止以避免截断归档: {err}",
                root.display()
            ));
        }
        let entry = entry_res.ctx_fmt(format_args!(
            "枚举配置目录 '{}' 失败，已中止以避免截断归档",
            root.display()
        ))?;
        if entry.depth() == 0 || !entry.file_type().is_file() {
            continue;
        }
        if check_symlink_or_reparse_point(entry.path())? {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .ctx_quoted_path("路径剥离失败", entry.path())?;
        let rel_zip = to_zip_path(rel);
        if !is_allowed_config_rel_path(&rel_zip, excluded_top_dirs, excluded_top_files) {
            continue;
        }
        out.push((rel_zip, entry.path().to_path_buf()));
    }
    if let Some(err) = inspect_err.borrow_mut().take() {
        return Err(format!(
            "检查配置目录 '{}' 条目失败，已中止以避免截断归档: {err}",
            root.display()
        ));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// 全量书稿备份组件在磁盘上的根（None/空 = 该组件不存在）。
pub(crate) struct ComponentRoots {
    pub(crate) status: Option<PathBuf>,
    pub(crate) drafts: Option<PathBuf>,
    pub(crate) lancedb: Option<PathBuf>,
    pub(crate) wiki: Option<PathBuf>,
    pub(crate) snapshots: Option<PathBuf>,
    pub(crate) qm_drafts: Option<PathBuf>,
    /// 已按文件名排序的顶层白名单书魂文档 `(filename, disk_path)`。
    pub(crate) root_docs: Vec<(String, PathBuf)>,
    /// 已按相对路径排序的 `.novel/` 配置与账本文件 `(rel_zip_path, disk_path)`。
    pub(crate) novel_configs: Vec<(String, PathBuf)>,
    /// 已按相对路径排序的 `.niko-buddy/` 配置文件 `(rel_zip_path, disk_path)`。
    pub(crate) niko_buddy_configs: Vec<(String, PathBuf)>,
}

impl ComponentRoots {
    fn empty() -> Self {
        Self {
            status: None,
            drafts: None,
            lancedb: None,
            wiki: None,
            snapshots: None,
            qm_drafts: None,
            root_docs: Vec::new(),
            novel_configs: Vec::new(),
            niko_buddy_configs: Vec::new(),
        }
    }

    pub(crate) fn from_project(project: &Path) -> Result<Self, String> {
        Self::from_project_with_probe(project, probe_entry)
    }

    pub(super) fn from_project_with_probe<F>(project: &Path, mut probe: F) -> Result<Self, String>
    where
        F: FnMut(&Path) -> Result<EntryProbe, String>,
    {
        Self::from_project_with_probe_dyn(project, &mut probe)
    }

    fn from_project_with_probe_dyn(
        project: &Path,
        probe: &mut dyn FnMut(&Path) -> Result<EntryProbe, String>,
    ) -> Result<Self, String> {
        // BLOCKING-R2-02 + DEF-W2-021：仅 ErrorKind::NotFound 视为缺失；非 NotFound 元数据错误 fail-closed 上抛。
        if matches!(probe(project)?, EntryProbe::Symlink) {
            return Ok(Self::empty());
        }

        // BLOCKING-R2-02：多级子路径先确认中间父目录（`.novel` / `.niko-buddy`）为真实目录且非符号链接/重解析点。
        let novel_dir = project.join(NOVEL_DIR_REL);
        let niko_dir = project.join(NIKO_BUDDY_DIR_REL);
        let novel_dir_ok = matches!(probe(&novel_dir)?, EntryProbe::Dir);
        let niko_dir_ok = matches!(probe(&niko_dir)?, EntryProbe::Dir);

        let status = project.join(STATUS_REL);
        let drafts = project.join(DRAFTS_REL);
        let legacy_lancedb = project.join(LANCEDB_REL);
        let resolved_lancedb = if let Some(local_base) =
            crate::local_index_store::resolve_local_index_base_for_project(project)
        {
            let local_lancedb = crate::local_index_store::resolve_lancedb_dir_readonly(project);
            let local_valid = local_lancedb != legacy_lancedb
                && crate::local_index_store::validate_managed_local_index_path(
                    &local_base,
                    &local_lancedb,
                )
                .is_ok();
            if local_valid && matches!(probe(&local_lancedb)?, EntryProbe::Dir) {
                Some(local_lancedb)
            } else if niko_dir_ok && matches!(probe(&legacy_lancedb)?, EntryProbe::Dir) {
                Some(legacy_lancedb)
            } else {
                None
            }
        } else if niko_dir_ok && matches!(probe(&legacy_lancedb)?, EntryProbe::Dir) {
            Some(legacy_lancedb)
        } else {
            None
        };
        // BLOCKING-1 + Issue #96：QM/ 优先于 wiki/；仅当 QM/ 明确不存在（ErrorKind::NotFound）且 wiki/ 为真实目录时回退 wiki/；
        // 若 QM/ 或 wiki/ 以非目录普通文件/非常规条目存在于磁盘，显式报错而非静默跳过。
        let qm = project.join(QM_REL);
        let legacy_wiki = project.join(LEGACY_WIKI_REL);
        let wiki = match probe(&qm)? {
            EntryProbe::Dir => Some(qm),
            EntryProbe::Missing => match probe(&legacy_wiki)? {
                EntryProbe::Dir => Some(legacy_wiki),
                EntryProbe::Missing | EntryProbe::Symlink => None,
                EntryProbe::File | EntryProbe::Other => {
                    return Err(format!(
                        "备份路径 '{}' 不是目录（检测到普通文件或非常规类型），已中止备份",
                        legacy_wiki.display()
                    ));
                }
            },
            EntryProbe::Symlink => None,
            EntryProbe::File | EntryProbe::Other => {
                return Err(format!(
                    "备份路径 '{}' 不是目录（检测到普通文件或非常规类型），已中止备份",
                    qm.display()
                ));
            }
        };
        let snapshots = project.join(SNAPSHOTS_REL);
        let qm_drafts = project.join(QM_DRAFTS_REL);
        let mut root_docs: Vec<(String, PathBuf)> = Vec::new();
        for name in ROOT_DOC_WHITELIST {
            let p = project.join(name);
            if matches!(probe(&p)?, EntryProbe::File) {
                root_docs.push((name.to_string(), p));
            }
        }
        root_docs.sort_by(|a, b| a.0.cmp(&b.0));

        let novel_configs = if novel_dir_ok {
            collect_filtered_config_files(
                &novel_dir,
                NOVEL_CONFIG_EXCLUDED_TOP_DIRS,
                NOVEL_CONFIG_EXCLUDED_TOP_FILES,
            )?
        } else {
            Vec::new()
        };
        let niko_buddy_configs = if niko_dir_ok {
            collect_filtered_config_files(
                &niko_dir,
                NIKO_BUDDY_CONFIG_EXCLUDED_TOP_DIRS,
                NIKO_BUDDY_CONFIG_EXCLUDED_TOP_FILES,
            )?
        } else {
            Vec::new()
        };

        Ok(ComponentRoots {
            status: if novel_dir_ok && matches!(probe(&status)?, EntryProbe::File) {
                Some(status)
            } else {
                None
            },
            drafts: if novel_dir_ok && matches!(probe(&drafts)?, EntryProbe::Dir) {
                Some(drafts)
            } else {
                None
            },
            lancedb: resolved_lancedb,
            wiki,
            snapshots: if novel_dir_ok && matches!(probe(&snapshots)?, EntryProbe::Dir) {
                Some(snapshots)
            } else {
                None
            },
            qm_drafts: matches!(probe(&qm_drafts)?, EntryProbe::Dir).then_some(qm_drafts),
            root_docs,
            novel_configs,
            niko_buddy_configs,
        })
    }

    /// 任一组件存在即返回 true（供 `has_current_state` 与 `auto_backup` 统一判定）。
    pub(crate) fn has_any(&self) -> bool {
        self.status.is_some()
            || self.drafts.is_some()
            || self.lancedb.is_some()
            || self.wiki.is_some()
            || self.snapshots.is_some()
            || self.qm_drafts.is_some()
            || !self.root_docs.is_empty()
            || !self.novel_configs.is_empty()
            || !self.niko_buddy_configs.is_empty()
    }
}

/// 枚举一个组件目录下的全部普通文件 → (zip 内路径, 磁盘路径)，按 zip 路径排序。
/// 不跟随符号链接/Windows 重解析点，并硬排除子级 `backups` 与 `.t34c-*`；
/// 任何 WalkDir 或元数据 I/O 失败均直接返回 `Err`（fail-closed），绝不静默丢弃文件后生成截断备份。
pub(crate) fn enumerate_dir(
    root: &Path,
    zip_prefix: &str,
) -> Result<Vec<(String, PathBuf)>, String> {
    enumerate_dir_with_check(root, zip_prefix, &check_symlink_or_reparse_point)
}

pub(super) fn enumerate_dir_with_check(
    root: &Path,
    zip_prefix: &str,
    check_link: &dyn Fn(&Path) -> Result<bool, String>,
) -> Result<Vec<(String, PathBuf)>, String> {
    if check_link(root)? {
        return Ok(Vec::new());
    }
    let inspect_err = std::rc::Rc::new(std::cell::RefCell::new(None::<String>));
    let inspect_err_cb = std::rc::Rc::clone(&inspect_err);
    let mut out: Vec<(String, PathBuf)> = Vec::new();
    for entry_res in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(move |entry| {
            if inspect_err_cb.borrow().is_some() {
                return false;
            }
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_symlink() {
                return false;
            }
            match check_link(entry.path()) {
                Ok(true) => return false,
                Ok(false) => {}
                Err(err) => {
                    *inspect_err_cb.borrow_mut() = Some(err);
                    return false;
                }
            }
            let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            !(lower == "backups" || lower.starts_with(".t34c-"))
        })
    {
        if let Some(err) = inspect_err.borrow_mut().take() {
            return Err(format!(
                "检查备份目录 '{}' 条目失败，已中止以避免截断归档: {err}",
                root.display()
            ));
        }
        let entry = entry_res.ctx_fmt(format_args!(
            "枚举备份目录 '{}' 失败，已中止以避免截断归档",
            root.display()
        ))?;
        if entry.depth() == 0 || !entry.file_type().is_file() {
            continue;
        }
        if check_link(entry.path())? {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .ctx_quoted_path("路径剥离失败", entry.path())?
            .to_path_buf();
        let name = format!("{zip_prefix}{}", to_zip_path(&rel));
        out.push((name, entry.path().to_path_buf()));
    }
    if let Some(err) = inspect_err.borrow_mut().take() {
        return Err(format!(
            "检查备份目录 '{}' 条目失败，已中止以避免截断归档: {err}",
            root.display()
        ));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// 全部数据条目（status → drafts → lancedb → wiki → snapshots → qm-drafts → root-docs 组内有序）。
/// 兼容 v1：当后 4 个组件皆空时，条目序列与 v1 逐字节一致。
pub(crate) fn enumerate_entries(roots: &ComponentRoots) -> Result<Vec<(String, PathBuf)>, String> {
    let mut all = Vec::new();
    if let Some(s) = &roots.status {
        all.push((format!("{STATUS_PREFIX}status.json"), s.clone()));
    }
    if let Some(d) = &roots.drafts {
        all.extend(enumerate_dir(d, DRAFTS_PREFIX)?);
    }
    if let Some(l) = &roots.lancedb {
        all.extend(enumerate_dir(l, LANCEDB_PREFIX)?);
    }
    if let Some(w) = &roots.wiki {
        all.extend(enumerate_dir(w, WIKI_PREFIX)?);
    }
    if let Some(sn) = &roots.snapshots {
        all.extend(enumerate_dir(sn, SNAPSHOTS_PREFIX)?);
    }
    if let Some(qd) = &roots.qm_drafts {
        all.extend(enumerate_dir(qd, QM_DRAFTS_PREFIX)?);
    }
    for (name, path) in &roots.root_docs {
        all.push((format!("{ROOT_DOCS_PREFIX}{name}"), path.clone()));
    }
    for (rel, path) in &roots.novel_configs {
        all.push((format!("{NOVEL_CONFIGS_PREFIX}{rel}"), path.clone()));
    }
    for (rel, path) in &roots.niko_buddy_configs {
        all.push((format!("{NIKO_BUDDY_CONFIGS_PREFIX}{rel}"), path.clone()));
    }
    Ok(all)
}

/// 流式读取文件：同时喂给 zip writer 和 per-file hasher，返回 (len, hex)。
///
/// 单遍完成「写入 + 摘要」，每 64 KiB 轮询一次取消标志，大文件不驻留内存。
#[cfg(test)]
pub(crate) fn copy_and_hash(
    file: &mut fs::File,
    sink: &mut ZipWriter<fs::File>,
    cancel: Option<&AtomicBool>,
) -> Result<(u64, String), String> {
    let mut hasher = Sha256::new();
    let mut len: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(BACKUP_CANCELLED_ERR.to_string());
        }
        let n = file.read(&mut buf).ctx("读取源文件失败")?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        sink.write_all(&buf[..n]).ctx("写入 zip 失败")?;
        len += n as u64;
    }
    Ok((len, hex(&hasher.finalize())))
}

/// 流式计算单文件 SHA-256（不驻留整文件内存），返回 (len, hex)。
pub(crate) fn hash_file(path: &Path) -> Result<(u64, String), String> {
    let mut f = fs::File::open(path).ctx_fmt(format_args!("打开 {} 失败", path.display()))?;
    let mut hasher = Sha256::new();
    let mut len: u64 = 0;
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = f.read(&mut buf).ctx("读取文件失败")?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        len += n as u64;
    }
    Ok((len, hex(&hasher.finalize())))
}

/// 从磁盘条目集计算内容层摘要（verify 用；记录格式必须与 pack 侧完全一致）。
pub(crate) fn compute_content_digest_from_disk(
    entries: &[(String, PathBuf)],
) -> Result<String, String> {
    let mut digest = Sha256::new();
    for (name, path) in entries {
        let (len, file_hex) = hash_file(path)?;
        digest.update(name.as_bytes());
        digest.update(b"\0");
        digest.update(len.to_le_bytes());
        digest.update(b"\0");
        digest.update(file_hex.as_bytes());
        digest.update(b"\n");
    }
    Ok(hex(&digest.finalize()))
}

// ──────────────────────────────────────────────────────────────────────────
// zip 选项 / 容器哈希 / sidecar 路径
// ──────────────────────────────────────────────────────────────────────────

pub(crate) fn base_opts() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
}

pub(crate) fn stream_file_sha256(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).ctx("打开文件计算 SHA-256 失败")?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = f.read(&mut buf).ctx("读取文件计算 SHA-256 失败")?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

pub(crate) fn sidecar_path(zip_path: &Path) -> PathBuf {
    let mut s = zip_path.as_os_str().to_os_string();
    s.push(".sha256");
    PathBuf::from(s)
}

// ──────────────────────────────────────────────────────────────────────────
// 解包读原语 / staging 路径安全
// ──────────────────────────────────────────────────────────────────────────

/// 解密感知地读取 zip 内指定条目为字节（AES 口令可选），带单条目与累计解压体积上限（防 zip 炸弹）。
pub(crate) fn read_entry_bytes(
    archive: &mut ZipArchive<fs::File>,
    index: usize,
    pass: Option<&str>,
    max_entry_bytes: u64,
    total_read: &mut u64,
    max_total_bytes: u64,
) -> Result<Vec<u8>, String> {
    let zf = match pass {
        Some(p) => archive
            .by_index_decrypt(index, p.as_bytes())
            .map_err(map_zip_read_err)?,
        None => archive.by_index(index).map_err(map_zip_read_err)?,
    };

    // 快拒：先校验 header 声明的未压缩字节数
    let declared_size = zf.size();
    if declared_size > max_entry_bytes {
        return Err(format!(
            "安全拦截：zip 条目声明解压体积 {declared_size} 字节超过单条目上限 {max_entry_bytes} 字节"
        ));
    }
    let remaining_total = max_total_bytes.saturating_sub(*total_read);
    if declared_size > remaining_total {
        return Err(format!(
            "安全拦截：zip 累计解压体积将超过总上限 {max_total_bytes} 字节"
        ));
    }

    // 流式封顶：take(limit + 1) 防伪造 header size 的 zip 炸弹撑爆内存
    let effective_limit = max_entry_bytes.min(remaining_total);
    let read_cap = effective_limit.saturating_add(1);
    let mut buf = Vec::new();
    zf.take(read_cap)
        .read_to_end(&mut buf)
        .ctx("解压读取失败")?;

    let actual_len = buf.len() as u64;
    if actual_len > max_entry_bytes {
        return Err(format!(
            "安全拦截：zip 条目实际解压体积超过单条目上限 {max_entry_bytes} 字节"
        ));
    }
    if actual_len > remaining_total {
        return Err(format!(
            "安全拦截：zip 累计实际解压体积超过总上限 {max_total_bytes} 字节"
        ));
    }

    *total_read = total_read.saturating_add(actual_len);
    Ok(buf)
}

pub(crate) fn map_zip_read_err(e: ZipError) -> String {
    match &e {
        ZipError::InvalidPassword => "密码错误或文件损坏".to_string(),
        other => format!("读取 zip 失败: {other}"),
    }
}

/// staging 内全部 7 组件根（从解压产物构造；非 NotFound 元数据错误 fail-closed 上抛）。
pub(crate) fn staged_roots(staging: &Path) -> Result<ComponentRoots, String> {
    let status = staging.join("status").join("status.json");
    let drafts = staging.join("drafts");
    let lancedb = staging.join("canon-lancedb");
    let wiki = staging.join("wiki");
    let snapshots = staging.join("snapshots");
    let qm_drafts = staging.join("qm-drafts");
    let root_docs_dir = staging.join("root-docs");
    let mut root_docs: Vec<(String, PathBuf)> = Vec::new();
    for name in ROOT_DOC_WHITELIST {
        let p = root_docs_dir.join(name);
        if matches!(probe_entry(&p)?, EntryProbe::File) {
            root_docs.push((name.to_string(), p));
        }
    }
    root_docs.sort_by(|a, b| a.0.cmp(&b.0));

    let novel_configs_dir = staging.join("novel-configs");
    let novel_configs = if matches!(probe_entry(&novel_configs_dir)?, EntryProbe::Dir) {
        enumerate_dir(&novel_configs_dir, "")?
    } else {
        Vec::new()
    };
    let niko_buddy_configs_dir = staging.join("niko-buddy-configs");
    let niko_buddy_configs = if matches!(probe_entry(&niko_buddy_configs_dir)?, EntryProbe::Dir) {
        enumerate_dir(&niko_buddy_configs_dir, "")?
    } else {
        Vec::new()
    };

    Ok(ComponentRoots {
        status: matches!(probe_entry(&status)?, EntryProbe::File).then_some(status),
        drafts: matches!(probe_entry(&drafts)?, EntryProbe::Dir).then_some(drafts),
        lancedb: matches!(probe_entry(&lancedb)?, EntryProbe::Dir).then_some(lancedb),
        wiki: matches!(probe_entry(&wiki)?, EntryProbe::Dir).then_some(wiki),
        snapshots: matches!(probe_entry(&snapshots)?, EntryProbe::Dir).then_some(snapshots),
        qm_drafts: matches!(probe_entry(&qm_drafts)?, EntryProbe::Dir).then_some(qm_drafts),
        root_docs,
        novel_configs,
        niko_buddy_configs,
    })
}

pub(crate) fn collect_staged_config_files(
    staging: &Path,
    staged_subdir: &str,
    is_allowed_rel: fn(&str) -> bool,
) -> Result<Vec<(String, PathBuf)>, String> {
    let staged_dir = staging.join(staged_subdir);
    match probe_entry(&staged_dir) {
        Ok(EntryProbe::Missing) => return Ok(Vec::new()),
        Ok(EntryProbe::Dir) => {}
        Ok(_) => {
            return Err(format!(
                "暂存目录组件 {staged_subdir} 不是合法目录 ({})，已中止替换",
                staged_dir.display()
            ));
        }
        Err(e) => {
            return Err(format!(
                "检查暂存目录组件 {staged_subdir} ({}) 失败，已中止替换: {e}",
                staged_dir.display()
            ));
        }
    }
    let entries = enumerate_dir(&staged_dir, "")
        .map_err(|_| format!("枚举暂存目录组件 {staged_subdir} 失败，已中止替换"))?;
    for (rel, _) in &entries {
        if !is_allowed_rel(rel) {
            return Err(format!(
                "安全拦截：暂存配置条目 \"{staged_subdir}/{rel}\" 不在允许范围内，已中止替换"
            ));
        }
    }
    Ok(entries)
}

/// Zip-Slip 防护的安全目标路径拼接（限定在单组件根目录内，逐 Component 拒绝逃逸与非法字符）。
/// 覆盖全部组件前缀；`root-docs/` 严格仅允许白名单 3 文件，`novel-configs/` 与 `niko-buddy-configs/` 严格校验配置白名单。
/// 返回 None 表示该条目应跳过（不属于任何已知组件前缀或为空目录条目）。
pub(crate) fn safe_staging_target(
    staging_canonical: &Path,
    entry_name: &str,
) -> Result<Option<PathBuf>, String> {
    let (prefix, component) = if entry_name.starts_with(STATUS_PREFIX) {
        (STATUS_PREFIX, "status")
    } else if entry_name.starts_with(DRAFTS_PREFIX) {
        (DRAFTS_PREFIX, "drafts")
    } else if entry_name.starts_with(LANCEDB_PREFIX) {
        (LANCEDB_PREFIX, "canon-lancedb")
    } else if entry_name.starts_with(WIKI_PREFIX) {
        (WIKI_PREFIX, "wiki")
    } else if entry_name.starts_with(SNAPSHOTS_PREFIX) {
        (SNAPSHOTS_PREFIX, "snapshots")
    } else if entry_name.starts_with(QM_DRAFTS_PREFIX) {
        (QM_DRAFTS_PREFIX, "qm-drafts")
    } else if entry_name.starts_with(ROOT_DOCS_PREFIX) {
        (ROOT_DOCS_PREFIX, "root-docs")
    } else if entry_name.starts_with(NOVEL_CONFIGS_PREFIX) {
        (NOVEL_CONFIGS_PREFIX, "novel-configs")
    } else if entry_name.starts_with(NIKO_BUDDY_CONFIGS_PREFIX) {
        (NIKO_BUDDY_CONFIGS_PREFIX, "niko-buddy-configs")
    } else {
        return Ok(None);
    };

    let relative = &entry_name[prefix.len()..];
    if relative.is_empty() {
        return Ok(None);
    }

    // 拒绝反斜杠、控制字符（含 NUL/换行）与 Windows ADS 冒号 `:`
    if relative
        .chars()
        .any(|c| c == '\\' || c == ':' || c.is_control())
    {
        return Err(format!(
            "安全拦截：zip 条目 \"{entry_name}\" 含非法路径字符（反斜杠/控制字符/冒号）"
        ));
    }

    let component_root = staging_canonical.join(component);
    let mut dest = component_root.clone();
    for comp in Path::new(relative).components() {
        match comp {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(format!(
                    "安全拦截：zip 条目 \"{entry_name}\" 试图越出组件目录 \"{component}\""
                ));
            }
            std::path::Component::CurDir => {}
            std::path::Component::Normal(seg) => {
                let seg_str = seg.to_string_lossy();
                if seg_str.contains('\\') || seg_str.contains(':') {
                    return Err(format!("安全拦截：zip 条目 \"{entry_name}\" 含非法路径段"));
                }
                dest.push(seg);
            }
        }
    }

    if !dest.starts_with(&component_root) || dest == component_root {
        return Err(format!(
            "安全拦截：zip 条目 \"{entry_name}\" 试图写入组件目录之外的位置 {}",
            dest.display()
        ));
    }

    if prefix == ROOT_DOCS_PREFIX && !ROOT_DOC_WHITELIST.contains(&relative) {
        return Err(format!(
            "安全拦截：root-docs 条目 \"{entry_name}\" 不在白名单（soul.md/schema.md/purpose.md）内"
        ));
    }
    if prefix == NOVEL_CONFIGS_PREFIX || prefix == NIKO_BUDDY_CONFIGS_PREFIX {
        let normalized_rel = to_zip_path(
            dest.strip_prefix(&component_root)
                .map_err(|_| format!("安全拦截：配置条目 \"{entry_name}\" 相对路径归一化失败"))?,
        );
        let allowed = if prefix == NOVEL_CONFIGS_PREFIX {
            is_allowed_novel_config_rel(&normalized_rel)
        } else {
            is_allowed_niko_buddy_config_rel(&normalized_rel)
        };
        if !allowed {
            return Err(format!(
                "安全拦截：配置条目 \"{entry_name}\" 不在允许的配置白名单范围内"
            ));
        }
    }

    Ok(Some(dest))
}

#[cfg(test)]
#[path = "export_fs_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "export_fs_w3c6_tests.rs"]
mod w3c6_tests;
