// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! file-sync watch-filter 纯函数层——M2-1 自 `file_sync.rs` 增量剥离（S4 单轮收敛，fs_archive 模式）。
//!
//! 收容：[`SourceWatchConfig`] 默认/归一化、[`SourceWatchRules`] 监视判定
//! （[`should_watch_rel`] / [`normalize_rel_path`] / 通配 [`wildcard_match`] /
//! 扩展名与目录归一化）、任务合并 [`merge_kind`]（经 [`FileChangeKind`]）、
//! 路径键 [`normalize_key`] / [`normalize_path_key`] 与稳定哈希
//! [`stable_path_hash`]、路径键 `path_key` 与原子 JSON 读写（`read_json` / `write_json` / `now_ms`）——全部确定性。
//! `file_sync.rs` 经 `pub` / `pub(crate) use` 回引，外部 import 面零变化
//! （外部引用留守原文件：5 个 Tauri 命令、`FileSyncState`、`mark_app_write_path`）。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use sha2::{Digest, Sha256};
use serde::{Deserialize, Serialize};

const DEFAULT_SOURCE_WATCH_CONFIG_JSON: &str =
    include_str!("../../../src/lib/source-watch-defaults.json");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceWatchConfig {
    #[serde(default = "default_source_watch_enabled")]
    pub(crate) enabled: bool,
    #[serde(default = "default_source_watch_auto_ingest")]
    pub(crate) auto_ingest: bool,
    #[serde(default = "default_source_watch_include_extensions")]
    pub(crate) include_extensions: Vec<String>,
    #[serde(default = "default_source_watch_exclude_extensions")]
    pub(crate) exclude_extensions: Vec<String>,
    #[serde(default = "default_source_watch_exclude_dirs")]
    pub(crate) exclude_dirs: Vec<String>,
    #[serde(default = "default_source_watch_exclude_globs")]
    pub(crate) exclude_globs: Vec<String>,
    #[serde(default = "default_source_watch_max_file_size_mb")]
    pub(crate) max_file_size_mb: u64,
}

impl SourceWatchConfig {
    fn fallback_defaults() -> Self {
        Self {
            enabled: true,
            auto_ingest: true,
            include_extensions: [
                "md", "mdx", "txt", "pdf", "docx", "pptx", "xls", "xlsx", "odt", "odp", "ods",
                "rtf", "html", "htm", "csv",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            exclude_extensions: [
                "tmp",
                "temp",
                "bak",
                "swp",
                "part",
                "partial",
                "crdownload",
                "exe",
                "dll",
                "so",
                "dylib",
                "bin",
                "iso",
                "dmg",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            exclude_dirs: [
                ".git",
                ".svn",
                ".hg",
                ".obsidian",
                ".idea",
                ".vscode",
                "node_modules",
                ".cache",
                "__pycache__",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            exclude_globs: ["~$*", ".~lock.*#", "*.draft.*", "draft-*", "*.private.*"]
                .into_iter()
                .map(str::to_string)
                .collect(),
            max_file_size_mb: 100,
        }
    }
}

/// 反序列化内置默认 JSON 用的无 default 回调视图，防止 `OnceLock::get_or_init` 重入死锁。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DefaultSourceWatchConfigRaw {
    enabled: bool,
    auto_ingest: bool,
    include_extensions: Vec<String>,
    exclude_extensions: Vec<String>,
    exclude_dirs: Vec<String>,
    exclude_globs: Vec<String>,
    max_file_size_mb: u64,
}

static DEFAULT_SOURCE_WATCH_CONFIG: OnceLock<SourceWatchConfig> = OnceLock::new();

fn default_source_watch_config() -> &'static SourceWatchConfig {
    DEFAULT_SOURCE_WATCH_CONFIG.get_or_init(|| {
        serde_json::from_str::<DefaultSourceWatchConfigRaw>(DEFAULT_SOURCE_WATCH_CONFIG_JSON)
            .map(|raw| SourceWatchConfig {
                enabled: raw.enabled,
                auto_ingest: raw.auto_ingest,
                include_extensions: raw.include_extensions,
                exclude_extensions: raw.exclude_extensions,
                exclude_dirs: raw.exclude_dirs,
                exclude_globs: raw.exclude_globs,
                max_file_size_mb: raw.max_file_size_mb,
            })
            .unwrap_or_else(|_| SourceWatchConfig::fallback_defaults())
    })
}

impl Default for SourceWatchConfig {
    fn default() -> Self {
        default_source_watch_config().clone()
    }
}

fn default_source_watch_enabled() -> bool {
    default_source_watch_config().enabled
}

fn default_source_watch_auto_ingest() -> bool {
    default_source_watch_config().auto_ingest
}

fn default_source_watch_include_extensions() -> Vec<String> {
    default_source_watch_config().include_extensions.clone()
}

fn default_source_watch_exclude_extensions() -> Vec<String> {
    default_source_watch_config().exclude_extensions.clone()
}

fn default_source_watch_exclude_dirs() -> Vec<String> {
    default_source_watch_config().exclude_dirs.clone()
}

fn default_source_watch_exclude_globs() -> Vec<String> {
    default_source_watch_config().exclude_globs.clone()
}

fn default_source_watch_max_file_size_mb() -> u64 {
    default_source_watch_config().max_file_size_mb
}

pub(crate) fn normalize_source_watch_config(
    config: Option<SourceWatchConfig>,
) -> SourceWatchConfig {
    let mut config = config.unwrap_or_default();
    config.include_extensions = normalize_ext_list(config.include_extensions);
    config.exclude_extensions = normalize_ext_list(config.exclude_extensions);
    config.exclude_dirs = normalize_string_list(config.exclude_dirs);
    config.exclude_globs = normalize_string_list(config.exclude_globs);
    config.max_file_size_mb = config.max_file_size_mb.clamp(1, 4096);
    config
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeKind {
    Created,
    Modified,
    Deleted,
}

pub(crate) fn merge_kind(existing: &FileChangeKind, incoming: &FileChangeKind) -> FileChangeKind {
    match (existing, incoming) {
        (FileChangeKind::Deleted, FileChangeKind::Created)
        | (FileChangeKind::Created, FileChangeKind::Deleted)
        | (_, FileChangeKind::Modified) => FileChangeKind::Modified,
        (_, kind) => kind.clone(),
    }
}

pub(crate) fn normalize_rel_path(path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(s) => parts.push(s.to_string_lossy().to_string()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

/// DEF-W2-073: 路径段级隐藏判定，与 `fs.rs` 文件树及前端 `source-watch-config.ts` 对齐。
/// 任意路径段以 `.` 开头（如 `raw/sources/.staging/doc.md`、`.hidden.md`、`.git/...`、`.DS_Store`）
/// 均视为隐藏路径并过滤，防止文件树不可见的临时/隐藏目录穿透监听触发自动 ingest。
pub(crate) fn has_hidden_path_segment(rel: &str) -> bool {
    rel.split(['/', '\\']).any(|seg| seg.starts_with('.'))
}

pub(crate) fn should_watch_rel(rel: &str, rules: &SourceWatchRules) -> bool {
    if rel.is_empty() || has_hidden_path_segment(rel) {
        return false;
    }
    let lower = rel.to_lowercase();
    if lower.contains("/.niko-buddy/")
        || lower.starts_with(".niko-buddy/")
        || lower.contains("/.llm-wiki/")
        || lower.starts_with(".llm-wiki/")
        // App-managed generated media is intentionally ignored here. The
        // source markdown references drive graph/index refresh; media bytes
        // themselves are not analyzed by the wiki pipeline.
        || lower.starts_with("qm/media/")
        || lower.starts_with("wiki/media/")
        || lower.ends_with(".ds_store")
    {
        return false;
    }
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    if name == "thumbs.db" || name == "desktop.ini" {
        return false;
    }
    if rules.matches_excluded_dir(&lower) {
        return false;
    }
    if !rules.exclude_globs_compiled.is_empty() {
        let rel_chars: Vec<char> = lower.chars().collect();
        let name_start = rel_chars
            .iter()
            .rposition(|&c| c == '/')
            .map(|i| i + 1)
            .unwrap_or(0);
        let name_chars = &rel_chars[name_start..];
        if rules.exclude_globs_compiled.iter().any(|pattern| {
            wildcard_match_inner(pattern, &rel_chars) || wildcard_match_inner(pattern, name_chars)
        }) {
            return false;
        }
    }
    if rel.starts_with("raw/sources/") {
        let ext = extension_of(name);
        if !ext.is_empty() && rules.exclude_extensions.contains(ext) {
            return false;
        }
        if !rules.include_extensions.is_empty()
            && (ext.is_empty() || !rules.include_extensions.contains(ext))
        {
            return false;
        }
        return true;
    }
    rel == "purpose.md"
        || rel == "schema.md"
        || (rel.starts_with("QM/") && rel.ends_with(".md"))
        || (rel.starts_with("wiki/") && rel.ends_with(".md"))
}

/// 目录层剪枝判定（供 `WalkDir::filter_entry` 使用）：
/// 严格保持与 [`should_watch_rel`] 语义等价，跳过隐藏目录（含 `.git`/`.niko-buddy`/`.llm-wiki`）、
/// `QM/media`、`wiki/media`、`exclude_dirs`（含 `node_modules` 及嵌套路径规则）与非监视顶层目录。
pub(crate) fn should_descend_dir(root: &Path, dir_path: &Path, rules: &SourceWatchRules) -> bool {
    let Ok(rel_path) = dir_path.strip_prefix(root) else {
        return false;
    };
    let Some(rel) = normalize_rel_path(rel_path) else {
        return false;
    };
    if rel.is_empty() {
        return true;
    }
    if has_hidden_path_segment(&rel) {
        return false;
    }
    let lower = rel.to_lowercase();
    if lower == "qm/media"
        || lower.starts_with("qm/media/")
        || lower == "wiki/media"
        || lower.starts_with("wiki/media/")
    {
        return false;
    }
    if rules.matches_excluded_dir_entry(&lower) {
        return false;
    }
    rel == "raw"
        || rel == "raw/sources"
        || rel.starts_with("raw/sources/")
        || rel == "QM"
        || rel.starts_with("QM/")
        || rel == "wiki"
        || rel.starts_with("wiki/")
}

struct CompiledExcludeDirPath {
    exact: String,
    prefix: String,
    middle: String,
    suffix: String,
}

pub(crate) struct SourceWatchRules<'a> {
    pub(crate) config: &'a SourceWatchConfig,
    include_extensions: BTreeSet<String>,
    exclude_extensions: BTreeSet<String>,
    exclude_dir_segments: BTreeSet<String>,
    exclude_dir_paths: Vec<CompiledExcludeDirPath>,
    exclude_globs_compiled: Vec<Vec<char>>,
}

impl<'a> SourceWatchRules<'a> {
    pub(crate) fn new(config: &'a SourceWatchConfig) -> Self {
        let mut exclude_dir_segments = BTreeSet::new();
        let mut exclude_dir_paths = Vec::new();
        for dir in &config.exclude_dirs {
            let norm = normalize_rel_string(dir).to_lowercase();
            if norm.is_empty() {
                continue;
            }
            if norm.contains('/') {
                let prefix = format!("{norm}/");
                let middle = format!("/{norm}/");
                let suffix = format!("/{norm}");
                exclude_dir_paths.push(CompiledExcludeDirPath {
                    exact: norm,
                    prefix,
                    middle,
                    suffix,
                });
            } else {
                exclude_dir_segments.insert(norm);
            }
        }
        let exclude_globs_compiled = config
            .exclude_globs
            .iter()
            .map(|glob| glob.to_lowercase().chars().collect::<Vec<char>>())
            .collect();
        Self {
            config,
            include_extensions: config.include_extensions.iter().cloned().collect(),
            exclude_extensions: config.exclude_extensions.iter().cloned().collect(),
            exclude_dir_segments,
            exclude_dir_paths,
            exclude_globs_compiled,
        }
    }

    fn matches_excluded_dir(&self, rel_lower: &str) -> bool {
        if !self.exclude_dir_segments.is_empty()
            && rel_lower
                .split('/')
                .any(|part| self.exclude_dir_segments.contains(part))
        {
            return true;
        }
        self.exclude_dir_paths.iter().any(|dir| {
            rel_lower == dir.exact
                || rel_lower.starts_with(&dir.prefix)
                || rel_lower.contains(&dir.middle)
        })
    }

    fn matches_excluded_dir_entry(&self, dir_rel_lower: &str) -> bool {
        if self.matches_excluded_dir(dir_rel_lower) {
            return true;
        }
        self.exclude_dir_paths
            .iter()
            .any(|dir| dir_rel_lower.ends_with(&dir.suffix))
    }
}

fn normalize_rel_string(value: &str) -> String {
    value.replace('\\', "/").trim_matches('/').to_string()
}

fn extension_of(name: &str) -> &str {
    name.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("")
}

fn normalize_ext_list(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| value.trim().trim_start_matches('.').to_lowercase())
        .filter(|value| !value.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn normalize_string_list(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
pub(crate) fn wildcard_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.to_lowercase().chars().collect::<Vec<_>>();
    let value = value.to_lowercase().chars().collect::<Vec<_>>();
    wildcard_match_inner(&pattern, &value)
}

fn wildcard_match_inner(pattern: &[char], value: &[char]) -> bool {
    let (mut p, mut v) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut match_after_star = 0usize;
    while v < value.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == value[v]) {
            p += 1;
            v += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            match_after_star = v;
            p += 1;
        } else if let Some(star_pos) = star {
            p = star_pos + 1;
            match_after_star += 1;
            v = match_after_star;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

pub(crate) fn stable_path_hash(path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    digest[..12].to_string()
}

pub(crate) fn normalize_key(path: &str) -> String {
    #[cfg(windows)]
    {
        path.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        path.to_string()
    }
}

pub(crate) fn normalize_path_key(path: &Path) -> String {
    normalize_key(&path.to_string_lossy().replace('\\', "/"))
}

pub(crate) fn dedup_event_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = BTreeSet::new();
    paths
        .into_iter()
        .filter(|path| seen.insert(path.clone()))
        .collect()
}

/// 仅对指向 root 之外的 symlink/junction 补充独立 Recursive watch，
/// 避免在已递归监听 &root 时重复挂接 raw/sources、QM、wiki。
pub(crate) fn supplemental_watch_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return Vec::new();
    };
    ["raw/sources", "QM", "wiki"]
        .into_iter()
        .filter_map(|rel| {
            let candidate = root.join(rel);
            let meta = fs::symlink_metadata(&candidate).ok()?;
            if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return None;
            }
            let canon_target = fs::canonicalize(&candidate).ok()?;
            (!canon_target.starts_with(&canon_root)).then_some(candidate)
        })
        .collect()
}

pub(crate) fn read_json<T>(path: PathBuf) -> Result<T, String>
where
    T: Default + for<'de> Deserialize<'de>,
{
    let text = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(format!("Failed to read '{}': {e}", path.display())),
    };
    serde_json::from_str(&text).map_err(|e| format!("Failed to parse '{}': {e}", path.display()))
}

fn write_json_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create '{}': {e}", parent.display()))?;
    }
    crate::commands::fs_atomic_batch::write_atomic_physical_bytes(path, bytes)
}

pub(crate) fn write_json<T: Serialize>(path: PathBuf, value: &T) -> Result<(), String> {
    let text =
        serde_json::to_string_pretty(value).map_err(|e| format!("JSON encode failed: {e}"))?;
    write_json_bytes(&path, text.as_bytes())
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn path_key(path: &Path) -> String {
    if let Ok(canonical) = path.canonicalize() {
        return normalize_path_key(&canonical);
    }

    let mut existing = path.to_path_buf();
    let mut suffix = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|name| name.to_os_string()) else {
            return normalize_path_key(path);
        };
        suffix.push(name);
        if !existing.pop() {
            return normalize_path_key(path);
        }
    }

    let Ok(mut canonical) = existing.canonicalize() else {
        return normalize_path_key(path);
    };
    for part in suffix.iter().rev() {
        canonical.push(part);
    }
    normalize_path_key(&canonical)
}

pub(crate) fn drain_watcher_overflow(
    overflow_flag: &AtomicBool,
    pending: &mut BTreeSet<PathBuf>,
    root: &Path,
) {
    if overflow_flag.swap(false, Ordering::Relaxed) {
        pending.insert(root.to_path_buf());
    }
}

pub(crate) fn handle_watcher_event(
    res: notify::Result<notify::Event>,
    tx: &std::sync::mpsc::SyncSender<PathBuf>,
    root_for_error: &Path,
    overflow_flag: &AtomicBool,
) {
    match res {
        Ok(event) => {
            for path in dedup_event_paths(event.paths) {
                if tx.try_send(path).is_err() {
                    // per-watcher 溢出标志：channel 已满时 try_send(root) 也会失败
                    overflow_flag.store(true, Ordering::Relaxed);
                    break;
                }
            }
        }
        Err(err) => {
            log::warn!("[file-sync] watcher error; scheduling rescan: {err}");
            if tx.try_send(root_for_error.to_path_buf()).is_err() {
                overflow_flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

pub(crate) fn ensure_sync_dir(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root.join(".niko-buddy"))
        .map_err(|e| format!("Failed to create .niko-buddy: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_defaults_matches_embedded_json() {
        let parsed: Option<SourceWatchConfig> =
            serde_json::from_str(DEFAULT_SOURCE_WATCH_CONFIG_JSON).ok();
        assert_eq!(parsed, Some(SourceWatchConfig::fallback_defaults()));
    }

    #[test]
    fn should_watch_rel_ignores_qm_media_case_insensitively() {
        let cfg = SourceWatchConfig::fallback_defaults();
        let rules = SourceWatchRules::new(&cfg);
        assert!(!should_watch_rel("QM/media/note.md", &rules));
        assert!(!should_watch_rel("qm/Media/caption.md", &rules));
        assert!(!should_watch_rel("QM/Media/caption.md", &rules));
        assert!(!should_watch_rel("wiki/media/note.md", &rules));
        assert!(should_watch_rel("QM/chapters/ch01.md", &rules));
        assert!(should_watch_rel("wiki/chapters/ch01.md", &rules));
        assert!(!should_watch_rel("chapters/ch01.md", &rules));
    }

    #[test]
    fn write_json_writes_and_replaces_atomically_without_tmp_leftovers() {
        let dir = std::env::temp_dir().join(format!(
            "nb-fsw-write-json-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let path = dir.join("nested").join("state.json");
        write_json(path.clone(), &serde_json::json!({ "seq": 1 })).unwrap();
        write_json(path.clone(), &serde_json::json!({ "seq": 2 })).unwrap();
        let parsed: serde_json::Value = read_json(path.clone()).unwrap();
        assert_eq!(parsed["seq"], 2);
        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftovers: {leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_json_fails_closed_on_corrupt_or_unreadable_path() {
        let dir = std::env::temp_dir().join(format!(
            "nb-fsw-read-json-failclosed-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        // Missing file -> Ok(default)
        let missing: serde_json::Value = read_json(dir.join("absent.json")).unwrap();
        assert_eq!(missing, serde_json::Value::Null);
        // Corrupt JSON -> Err
        let corrupt = dir.join("corrupt.json");
        fs::write(&corrupt, "{broken").unwrap();
        assert!(read_json::<serde_json::Value>(corrupt).is_err());
        // Unreadable (directory passed as file) -> Err, not default
        assert!(read_json::<serde_json::Value>(dir.clone()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn def_w2_073_should_watch_rel_rejects_hidden_segments_everywhere() {
        let mut cfg = SourceWatchConfig::fallback_defaults();
        // 即使 exclude_dirs 清空，任意 `.` 开头路径段仍必须被拦截，与 fs.rs / TS 侧保持一致
        cfg.exclude_dirs.clear();
        let rules = SourceWatchRules::new(&cfg);

        assert!(has_hidden_path_segment("raw/sources/.staging/doc.md"));
        assert!(has_hidden_path_segment(r"raw\sources\.staging\doc.md"));
        assert!(has_hidden_path_segment("raw/sources/.hidden.md"));
        assert!(!has_hidden_path_segment("raw/sources/doc.md"));

        assert!(!should_watch_rel("raw/sources/.staging/doc.md", &rules));
        assert!(!should_watch_rel("raw/sources/sub/.tmp/doc.md", &rules));
        assert!(!should_watch_rel("raw/sources/.hidden.md", &rules));
        assert!(!should_watch_rel("QM/.hidden/ch01.md", &rules));
        assert!(!should_watch_rel("wiki/.cache/ch01.md", &rules));
        assert!(!should_watch_rel(".DS_Store", &rules));
        assert!(!should_watch_rel(".git/config", &rules));
        assert!(!should_watch_rel(".novel/status.json", &rules));
        assert!(!should_watch_rel(".niko-buddy/sync.json", &rules));
        assert!(!should_watch_rel(".llm-wiki/state.json", &rules));

        // 合法路径（含 Wave A QM/ <-> wiki/ 双向路径）正常放行
        assert!(should_watch_rel("raw/sources/doc.md", &rules));
        assert!(should_watch_rel("raw/sources/nested/report.pdf", &rules));
        assert!(should_watch_rel("QM/chapters/ch01.md", &rules));
        assert!(should_watch_rel("wiki/chapters/ch01.md", &rules));
        assert!(should_watch_rel("purpose.md", &rules));
        assert!(should_watch_rel("schema.md", &rules));
    }
}

#[cfg(test)]
#[path = "file_sync_watch_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "file_sync_watch_w3c7_tests.rs"]
mod w3c7_tests;
