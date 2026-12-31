// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! #175 工作区安全模块：
//! 1. 原生 `std::fs::File::try_lock` OS 级工作区租约锁（`.novel/.workspace.lock`，非阻塞告警降级，绝不阻断打开项目或 MCP 启动）；
//! 2. 5s 热稿崩溃恢复日志（`.novel/.crash-recovery/<hash>.tmp`，原子写盘，非 JSON 避免触碰 `.novel/*.json` 单写者契约）；
//! 3. OneDrive / Dropbox / iCloud / Syncthing / 中文云盘冲突副本纯只读嗅探告警（严禁自动删除）。

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::agent_gate_policy::metadata_is_symlink_or_reparse_point;
use crate::commands::fs::{assert_safe_fs_path, write_atomic_physical_bytes};
use crate::err_ctx::{lock_recover, ResultCtxExt};
use crate::fs_scope;
use crate::mcp_server::trusted_workspaces::strip_verbatim_prefix;
use crate::panic_guard::{run_guarded_async, run_scope_guarded_blocking};

const NOVEL_DIR_NAME: &str = ".novel";
const WORKSPACE_LOCK_FILE_NAME: &str = ".workspace.lock";
const CRASH_RECOVERY_DIR_NAME: &str = ".crash-recovery";
const CRASH_RECOVERY_FILE_EXT: &str = ".tmp";
const CRASH_RECOVERY_HEADER: &str = "NIKO_CRASH_RECOVERY_V1";
const CRASH_RECOVERY_BODY_MARKER: &str = "\n---BODY---\n";
const MAX_CRASH_RECOVERY_BYTES: usize = 16 * 1024 * 1024;
const MAX_REL_PATH_LEN: usize = 1024;
const MAX_CONFLICT_SCAN_DEPTH: usize = 8;
const MAX_CONFLICT_SCAN_FILES: usize = 20_000;

const CONFLICT_SCAN_IGNORED_DIRS: &[&str] = &[
    ".git",
    ".novel",
    ".niko-buddy",
    ".cache",
    ".obsidian",
    "node_modules",
    "target",
    "dist",
];

const RESERVED_TARGET_ROOTS: &[&str] = &[".novel", ".git", ".niko-buddy"];

const ONEDRIVE_HOST_PREFIXES: &[&str] = &[
    "desktop-", "laptop-", "win-", "macbook", "imac", "surface", "pc-",
];

// ── Public DTOs ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLockNotice {
    pub acquired: bool,
    pub lock_path: String,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CrashRecoveryWriteResult {
    pub entry_id: String,
    pub recovery_file_path: String,
    pub updated_at_ms: u64,
    pub content_sha256: String,
    pub byte_length: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CrashRecoveryEntry {
    pub entry_id: String,
    pub target_rel_path: String,
    pub content: String,
    pub updated_at_ms: u64,
    pub base_mtime_ms: Option<u64>,
    pub disk_mtime_ms: Option<u64>,
    pub disk_content: Option<String>,
    pub is_newer_than_disk: bool,
    pub content_sha256: String,
    pub recovery_file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CrashRecoveryListResult {
    pub entries: Vec<CrashRecoveryEntry>,
    pub workspace_lock: WorkspaceLockNotice,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CrashRecoveryClearResult {
    pub removed_count: usize,
    pub removed_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudConflictCopy {
    pub rel_path: String,
    pub file_name: String,
    pub provider: String,
    pub suspected_original_rel_path: Option<String>,
    pub size_bytes: u64,
    pub modified_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudConflictScanResult {
    pub conflicts: Vec<CloudConflictCopy>,
    pub scanned_files: usize,
    pub truncated: bool,
}

// ── Native OS Workspace Advisory Lock (`std::fs::File::try_lock`) ───────────

/// 持有 OS 级非阻塞独占工作区锁的 RAII 句柄；Drop 或进程异常退出时由操作系统自动释放。
pub(crate) struct WorkspaceLockHandle {
    file: File,
    lock_path: PathBuf,
}

impl WorkspaceLockHandle {
    #[cfg(test)]
    pub(crate) fn lock_path(&self) -> &Path {
        &self.lock_path
    }
}

impl Drop for WorkspaceLockHandle {
    fn drop(&mut self) {
        if let Err(err) = self.file.unlock() {
            log::debug!(
                "[workspace_safety] unlock '{}' on drop returned: {err}",
                self.lock_path.display()
            );
        }
    }
}

static WORKSPACE_LOCKS: OnceLock<Mutex<HashMap<String, WorkspaceLockHandle>>> = OnceLock::new();

fn workspace_locks_store() -> &'static Mutex<HashMap<String, WorkspaceLockHandle>> {
    WORKSPACE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalized_workspace_lock_key(project_root: &Path) -> String {
    let stripped = strip_verbatim_prefix(project_root);
    crate::commands::file_sync_watch::normalize_path_key(&stripped)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

/// 尝试以原生 `std::fs::File::try_lock` 获取工作区 `.novel/.workspace.lock` 独占锁。
///
/// 硬裁决：当另一实例持有锁或底层卷不支持锁时，**绝不返回 Err 阻断打开项目或 MCP 启动**，
/// 而是降级返回 `Ok((None, WorkspaceLockNotice { acquired: false, warning: Some(...) }))`。
pub(crate) fn try_acquire_workspace_lock_raw(
    project_root: &Path,
) -> Result<(Option<WorkspaceLockHandle>, WorkspaceLockNotice), String> {
    let novel_dir = project_root.join(NOVEL_DIR_NAME);
    ensure_safe_writable_dir(&novel_dir, ".novel")?;

    let lock_path = novel_dir.join(WORKSPACE_LOCK_FILE_NAME);
    fs_scope::assert_path(&lock_path, fs_scope::Access::Write)?;
    assert_safe_fs_path(&lock_path)?;
    reject_existing_symlink_or_non_file(&lock_path, ".workspace.lock")?;

    let lock_path_display = format!("{NOVEL_DIR_NAME}/{WORKSPACE_LOCK_FILE_NAME}");
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .ctx_quoted_path("Failed to open workspace lock file", &lock_path)?;

    match file.try_lock() {
        Ok(()) => {
            let metadata_line = format!(
                "pid={}\nacquired_at_ms={}\n",
                std::process::id(),
                now_epoch_ms()
            );
            if let Err(err) = file
                .set_len(0)
                .and_then(|()| file.seek(SeekFrom::Start(0)))
                .and_then(|_| file.write_all(metadata_line.as_bytes()))
                .and_then(|()| file.flush())
            {
                log::warn!(
                    "[workspace_safety] failed to write lock metadata to '{}': {err}",
                    lock_path.display()
                );
            }
            let handle = WorkspaceLockHandle { file, lock_path };
            let notice = WorkspaceLockNotice {
                acquired: true,
                lock_path: lock_path_display,
                warning: None,
            };
            Ok((Some(handle), notice))
        }
        Err(fs::TryLockError::WouldBlock) => {
            log::warn!(
                "[workspace_safety] workspace lock busy (non-blocking degrade): '{}'",
                lock_path.display()
            );
            Ok((
                None,
                WorkspaceLockNotice {
                    acquired: false,
                    lock_path: lock_path_display,
                    warning: Some(
                        "检测到另一实例可能正在编辑此工作区，当前以非阻塞模式打开，请避免双端同时修改同一章节。"
                            .to_string(),
                    ),
                },
            ))
        }
        Err(fs::TryLockError::Error(err)) => {
            log::warn!(
                "[workspace_safety] workspace try_lock unsupported/error on '{}' (non-blocking degrade): {err}",
                lock_path.display()
            );
            Ok((
                None,
                WorkspaceLockNotice {
                    acquired: false,
                    lock_path: lock_path_display,
                    warning: Some(format!(
                        "当前文件系统未能启用 OS 工作区锁（已自动降级为非阻塞模式）：{err}"
                    )),
                },
            ))
        }
    }
}

/// 进程级单活跃工作区租约锁：同项目幂等放行；切项目时释放旧锁句柄；他实例占用时非阻塞降级告警。
/// 全程持 `WORKSPACE_LOCKS` 互斥锁完成判重、旧锁释放与 `try_acquire_workspace_lock_raw`，
/// 根绝同进程并发首检在解锁后争抢 OS 文件锁的 TOCTOU 自冲突误报。
pub(crate) fn ensure_session_workspace_lock(
    project_root: &Path,
) -> Result<WorkspaceLockNotice, String> {
    let key = normalized_workspace_lock_key(project_root);
    let lock_path_display = format!("{NOVEL_DIR_NAME}/{WORKSPACE_LOCK_FILE_NAME}");
    let mut map = lock_recover(workspace_locks_store());
    map.retain(|k, _| k.as_str() == key.as_str());
    if map.contains_key(&key) {
        return Ok(WorkspaceLockNotice {
            acquired: true,
            lock_path: lock_path_display,
            warning: None,
        });
    }
    let (handle_opt, notice) = try_acquire_workspace_lock_raw(project_root)?;
    if let Some(handle) = handle_opt {
        map.insert(key, handle);
    }
    Ok(notice)
}

#[cfg(test)]
pub(crate) fn release_session_workspace_lock(project_root: &Path) -> bool {
    let key = normalized_workspace_lock_key(project_root);
    let removed = lock_recover(workspace_locks_store()).remove(&key);
    let existed = removed.is_some();
    drop(removed);
    existed
}

// ── Path & Security Validation Helpers ──────────────────────────────────────

fn reject_control_or_traversal(raw: &str, label: &str) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Err(format!("{label} 不能为空"));
    }
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(format!("{label} 不允许包含控制字符或 NUL"));
    }
    if raw.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return Err(format!("{label} 不允许包含路径穿越 '..'"));
    }
    Ok(())
}

fn validate_project_root_dir(
    project_path: &str,
    access: fs_scope::Access,
) -> Result<PathBuf, String> {
    reject_control_or_traversal(project_path, "项目路径")?;
    let raw_root = Path::new(project_path);
    if raw_root
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("项目路径不允许包含 '..'".to_string());
    }
    fs_scope::assert_path(raw_root, access)?;
    assert_safe_fs_path(raw_root)?;

    let meta =
        fs::symlink_metadata(raw_root).ctx_quoted_path("无法读取项目根目录元数据", raw_root)?;
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "安全拒绝：项目根目录不允许为符号链接或重解析点：'{}'",
            raw_root.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!("项目路径不是目录：'{}'", raw_root.display()));
    }
    let canonical = fs::canonicalize(raw_root).ctx_quoted_path("无法规范化项目根目录", raw_root)?;
    Ok(strip_verbatim_prefix(&canonical))
}

fn reject_existing_symlink_or_non_file(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拒绝：{label} 不允许为符号链接或重解析点：'{}'",
                    path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!("{label} 不是普通文件：'{}'", path.display()));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("检查 {label} '{}' 失败：{err}", path.display())),
    }
}

fn ensure_safe_writable_dir(dir: &Path, label: &str) -> Result<(), String> {
    fs_scope::assert_path(dir, fs_scope::Access::Write)?;
    assert_safe_fs_path(dir)?;
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拒绝：{label} 目录不允许为符号链接或重解析点：'{}'",
                    dir.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!("{label} 路径不是目录：'{}'", dir.display()));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(dir).ctx_quoted_path("创建安全目录失败", dir)?;
            let meta = fs::symlink_metadata(dir).ctx_quoted_path("复核安全目录失败", dir)?;
            if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                return Err(format!(
                    "安全拒绝：{label} 目录创建后校验失败：'{}'",
                    dir.display()
                ));
            }
            Ok(())
        }
        Err(err) => Err(format!("检查 {label} 目录 '{}' 失败：{err}", dir.display())),
    }
}

fn normalize_target_rel_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_REL_PATH_LEN {
        return Err("目标相对路径不能为空且长度不得超过 1024 字符".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("目标相对路径不允许包含控制字符或 NUL".to_string());
    }
    let unified = trimmed.replace('\\', "/");
    if unified.starts_with('/') || unified.starts_with("//") {
        return Err("目标路径必须为项目内相对路径，不允许绝对路径".to_string());
    }
    if unified.as_bytes().get(1) == Some(&b':') {
        return Err("目标路径不允许包含盘符前缀".to_string());
    }

    let mut segments = Vec::new();
    for seg in unified.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("目标相对路径包含非法路径段：'{raw}'"));
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return Err("目标相对路径不能为空".to_string());
    }
    let first = segments[0];
    if RESERVED_TARGET_ROOTS
        .iter()
        .any(|reserved| first.eq_ignore_ascii_case(reserved))
    {
        return Err(format!(
            "安全拒绝：禁止针对内部保留目录 '{}' 写入热稿恢复日志",
            first
        ));
    }
    Ok(segments.join("/"))
}

fn compute_sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn recovery_entry_id(normalized_rel_path: &str) -> String {
    let digest = Sha256::digest(normalized_rel_path.as_bytes());
    hex::encode(&digest[..12])
}

fn validate_entry_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() != 24
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(format!("非法的恢复日志 entryId：'{raw}'"));
    }
    Ok(trimmed.to_string())
}

// ── Crash Recovery Envelope Format (`.novel/.crash-recovery/<hash>.tmp`) ────

struct ParsedRecoveryEnvelope {
    target_rel_path: String,
    updated_at_ms: u64,
    base_mtime_ms: Option<u64>,
    content_sha256: String,
    content: String,
}

fn encode_recovery_envelope(
    target_rel_path: &str,
    updated_at_ms: u64,
    base_mtime_ms: Option<u64>,
    content_sha256: &str,
    content: &str,
) -> String {
    let base_val = base_mtime_ms
        .map(|v| v.to_string())
        .unwrap_or_else(|| "none".to_string());
    format!(
        "{CRASH_RECOVERY_HEADER}\ntarget_rel_path: {target_rel_path}\nupdated_at_ms: {updated_at_ms}\nbase_mtime_ms: {base_val}\ncontent_sha256: {content_sha256}{CRASH_RECOVERY_BODY_MARKER}{content}"
    )
}

fn parse_recovery_envelope(raw: &str) -> Option<ParsedRecoveryEnvelope> {
    let (header_part, body) = raw.split_once(CRASH_RECOVERY_BODY_MARKER)?;
    let mut lines = header_part.lines();
    if lines.next()?.trim() != CRASH_RECOVERY_HEADER {
        return None;
    }

    let mut target_rel_path: Option<String> = None;
    let mut updated_at_ms: Option<u64> = None;
    let mut base_mtime_ms: Option<u64> = None;
    let mut content_sha256: Option<String> = None;

    for line in lines {
        let (key, val) = line.split_once(':')?;
        let key = key.trim();
        let val = val.trim();
        match key {
            "target_rel_path" => {
                target_rel_path = normalize_target_rel_path(val).ok();
            }
            "updated_at_ms" => {
                updated_at_ms = val.parse::<u64>().ok();
            }
            "base_mtime_ms" => {
                if val != "none" {
                    base_mtime_ms = val.parse::<u64>().ok();
                }
            }
            "content_sha256" if val.len() == 64 && val.bytes().all(|b| b.is_ascii_hexdigit()) => {
                content_sha256 = Some(val.to_ascii_lowercase());
            }
            _ => {}
        }
    }

    let target_rel_path = target_rel_path?;
    let updated_at_ms = updated_at_ms?;
    let content_sha256 = content_sha256?;
    if compute_sha256_hex(body.as_bytes()) != content_sha256 {
        return None;
    }

    Some(ParsedRecoveryEnvelope {
        target_rel_path,
        updated_at_ms,
        base_mtime_ms,
        content_sha256,
        content: body.to_string(),
    })
}

// ── Crash Recovery Core Operations ──────────────────────────────────────────

pub(crate) fn do_crash_recovery_write(
    project_path: &str,
    target_rel_path: &str,
    content: &str,
    base_mtime_ms: Option<u64>,
) -> Result<CrashRecoveryWriteResult, String> {
    if content.len() > MAX_CRASH_RECOVERY_BYTES {
        return Err(format!(
            "热稿恢复日志内容过大（{} bytes，上限 {} bytes）",
            content.len(),
            MAX_CRASH_RECOVERY_BYTES
        ));
    }

    let root = validate_project_root_dir(project_path, fs_scope::Access::Write)?;
    let normalized_rel = normalize_target_rel_path(target_rel_path)?;

    // 确认目标路径本身落在项目作用域内且无符号链接穿越（不触碰/修改目标正文文件）。
    let target_abs = root.join(&normalized_rel);
    fs_scope::assert_path(&target_abs, fs_scope::Access::Read)?;
    assert_safe_fs_path(&target_abs)?;

    let novel_dir = root.join(NOVEL_DIR_NAME);
    ensure_safe_writable_dir(&novel_dir, ".novel")?;
    let recovery_dir = novel_dir.join(CRASH_RECOVERY_DIR_NAME);
    ensure_safe_writable_dir(&recovery_dir, ".crash-recovery")?;

    let entry_id = recovery_entry_id(&normalized_rel);
    let file_name = format!("{entry_id}{CRASH_RECOVERY_FILE_EXT}");
    let tmp_path = recovery_dir.join(&file_name);
    fs_scope::assert_path(&tmp_path, fs_scope::Access::Write)?;
    assert_safe_fs_path(&tmp_path)?;
    reject_existing_symlink_or_non_file(&tmp_path, "恢复日志文件")?;

    let updated_at_ms = now_epoch_ms();
    let content_sha256 = compute_sha256_hex(content.as_bytes());
    let envelope = encode_recovery_envelope(
        &normalized_rel,
        updated_at_ms,
        base_mtime_ms,
        &content_sha256,
        content,
    );
    write_atomic_physical_bytes(&tmp_path, envelope.as_bytes())?;

    Ok(CrashRecoveryWriteResult {
        entry_id,
        recovery_file_path: format!("{NOVEL_DIR_NAME}/{CRASH_RECOVERY_DIR_NAME}/{file_name}"),
        updated_at_ms,
        content_sha256,
        byte_length: content.len(),
    })
}

fn read_disk_snapshot_safe(root: &Path, target_rel_path: &str) -> (Option<u64>, Option<String>) {
    let target_abs = root.join(target_rel_path);
    if fs_scope::assert_path(&target_abs, fs_scope::Access::Read).is_err()
        || assert_safe_fs_path(&target_abs).is_err()
    {
        return (None, None);
    }
    let Ok(meta) = fs::symlink_metadata(&target_abs) else {
        return (None, None);
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return (None, None);
    }
    let mtime_ms = metadata_mtime_ms(&meta);
    let content = fs::read_to_string(&target_abs).ok();
    (mtime_ms, content)
}

fn is_recovery_newer_than_disk(
    parsed: &ParsedRecoveryEnvelope,
    disk_mtime_ms: Option<u64>,
    disk_content: Option<&str>,
) -> bool {
    if let Some(disk_text) = disk_content {
        if disk_text == parsed.content {
            return false;
        }
    }
    match disk_mtime_ms {
        None => true,
        Some(disk_ms) => match parsed.base_mtime_ms {
            // 若记录了打开/上次保存时的磁盘基线 mtime，一旦磁盘已前进到更新版本，
            // 说明磁盘已被新保存覆盖，不得再用旧基线热稿提示覆盖（即便延迟写盘的 updated_at_ms 更大）。
            Some(base_ms) => disk_ms <= base_ms,
            None => parsed.updated_at_ms > disk_ms,
        },
    }
}

pub(crate) fn do_crash_recovery_list(
    project_path: &str,
) -> Result<CrashRecoveryListResult, String> {
    let root = validate_project_root_dir(project_path, fs_scope::Access::Read)?;

    // 尝试以非阻塞方式获取工作区锁：若项目不可写或被另一实例占用，均降级为非阻塞告警。
    let workspace_lock = match ensure_session_workspace_lock(&root) {
        Ok(notice) => notice,
        Err(err) => {
            log::warn!(
                "[workspace_safety] workspace lock check degraded for '{}': {err}",
                root.display()
            );
            WorkspaceLockNotice {
                acquired: false,
                lock_path: format!("{NOVEL_DIR_NAME}/{WORKSPACE_LOCK_FILE_NAME}"),
                warning: Some(format!("工作区锁状态检查已降级（非阻塞）：{err}")),
            }
        }
    };

    let recovery_dir = root.join(NOVEL_DIR_NAME).join(CRASH_RECOVERY_DIR_NAME);
    let Ok(dir_meta) = fs::symlink_metadata(&recovery_dir) else {
        return Ok(CrashRecoveryListResult {
            entries: Vec::new(),
            workspace_lock,
        });
    };
    if metadata_is_symlink_or_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return Err(format!(
            "安全拒绝：恢复日志目录异常或为符号链接：'{}'",
            recovery_dir.display()
        ));
    }
    fs_scope::assert_path(&recovery_dir, fs_scope::Access::Read)?;
    assert_safe_fs_path(&recovery_dir)?;

    let mut entries = Vec::new();
    let dir_iter =
        fs::read_dir(&recovery_dir).ctx_quoted_path("读取恢复日志目录失败", &recovery_dir)?;
    for entry_res in dir_iter {
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !file_name.ends_with(CRASH_RECOVERY_FILE_EXT) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            log::warn!(
                "[workspace_safety] skipping unreadable crash recovery file '{}'",
                path.display()
            );
            continue;
        };
        let Some(parsed) = parse_recovery_envelope(&raw) else {
            log::warn!(
                "[workspace_safety] skipping corrupted crash recovery file '{}'",
                path.display()
            );
            continue;
        };
        let entry_id = file_name
            .strip_suffix(CRASH_RECOVERY_FILE_EXT)
            .unwrap_or(file_name)
            .to_string();
        let (disk_mtime_ms, disk_content) = read_disk_snapshot_safe(&root, &parsed.target_rel_path);
        let is_newer_than_disk =
            is_recovery_newer_than_disk(&parsed, disk_mtime_ms, disk_content.as_deref());
        entries.push(CrashRecoveryEntry {
            entry_id,
            target_rel_path: parsed.target_rel_path,
            content: parsed.content,
            updated_at_ms: parsed.updated_at_ms,
            base_mtime_ms: parsed.base_mtime_ms,
            disk_mtime_ms,
            disk_content,
            is_newer_than_disk,
            content_sha256: parsed.content_sha256,
            recovery_file_path: format!("{NOVEL_DIR_NAME}/{CRASH_RECOVERY_DIR_NAME}/{file_name}"),
        });
    }

    entries.sort_by(|a, b| {
        b.updated_at_ms
            .cmp(&a.updated_at_ms)
            .then_with(|| a.target_rel_path.cmp(&b.target_rel_path))
    });

    Ok(CrashRecoveryListResult {
        entries,
        workspace_lock,
    })
}

fn remove_single_recovery_tmp(recovery_dir: &Path, entry_id: &str) -> Result<bool, String> {
    let valid_id = validate_entry_id(entry_id)?;
    let path = recovery_dir.join(format!("{valid_id}{CRASH_RECOVERY_FILE_EXT}"));
    fs_scope::assert_path(&path, fs_scope::Access::Write)?;
    assert_safe_fs_path(&path)?;
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                return Err(format!(
                    "安全拒绝：恢复日志目标非普通文件或为符号链接：'{}'",
                    path.display()
                ));
            }
            fs::remove_file(&path).ctx_quoted_path("删除恢复日志文件失败", &path)?;
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("检查恢复日志文件 '{}' 失败：{err}", path.display())),
    }
}

pub(crate) fn do_crash_recovery_clear(
    project_path: &str,
    target_rel_path: Option<&str>,
    entry_id: Option<&str>,
) -> Result<CrashRecoveryClearResult, String> {
    let root = validate_project_root_dir(project_path, fs_scope::Access::Write)?;
    // 参数校验前置（fail-closed）：即使 .crash-recovery 尚不存在也必须拒绝非法 entryId 或越界路径。
    let validated_entry_id = match entry_id {
        Some(id_raw) => Some(validate_entry_id(id_raw)?),
        None => None,
    };
    let validated_target_id = match (validated_entry_id.as_ref(), target_rel_path) {
        (None, Some(rel_raw)) => Some(recovery_entry_id(&normalize_target_rel_path(rel_raw)?)),
        _ => None,
    };
    let recovery_dir = root.join(NOVEL_DIR_NAME).join(CRASH_RECOVERY_DIR_NAME);

    let Ok(dir_meta) = fs::symlink_metadata(&recovery_dir) else {
        return Ok(CrashRecoveryClearResult {
            removed_count: 0,
            removed_ids: Vec::new(),
        });
    };
    if metadata_is_symlink_or_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return Err(format!(
            "安全拒绝：恢复日志目录异常或为符号链接：'{}'",
            recovery_dir.display()
        ));
    }
    fs_scope::assert_path(&recovery_dir, fs_scope::Access::Write)?;
    assert_safe_fs_path(&recovery_dir)?;

    let mut removed_ids = Vec::new();
    if let Some(id) = validated_entry_id.or(validated_target_id) {
        if remove_single_recovery_tmp(&recovery_dir, &id)? {
            removed_ids.push(id);
        }
    } else {
        let dir_iter =
            fs::read_dir(&recovery_dir).ctx_quoted_path("读取恢复日志目录失败", &recovery_dir)?;
        for entry_res in dir_iter {
            let Ok(entry) = entry_res else {
                continue;
            };
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(stem) = file_name.strip_suffix(CRASH_RECOVERY_FILE_EXT) else {
                continue;
            };
            if validate_entry_id(stem).is_err() {
                continue;
            }
            if remove_single_recovery_tmp(&recovery_dir, stem)? {
                removed_ids.push(stem.to_string());
            }
        }
        removed_ids.sort();
    }

    Ok(CrashRecoveryClearResult {
        removed_count: removed_ids.len(),
        removed_ids,
    })
}

// ── Cloud Sync Conflict Copy Read-Only Sniffer ──────────────────────────────

fn split_file_stem_and_ext(file_name: &str) -> (&str, &str) {
    match file_name.rfind('.') {
        Some(idx) if idx > 0 => (&file_name[..idx], &file_name[idx..]),
        _ => (file_name, ""),
    }
}

fn is_upper_alnum_host_token(token: &str) -> bool {
    if token.len() < 4 || token.len() > 32 {
        return false;
    }
    let mut has_upper = false;
    let mut has_digit = false;
    for b in token.bytes() {
        match b {
            b'A'..=b'Z' => has_upper = true,
            b'0'..=b'9' => has_digit = true,
            b'-' | b'_' => {}
            _ => return false,
        }
    }
    has_upper && has_digit
}

fn strip_optional_copy_counter(s: &str) -> &str {
    let trimmed = s.trim_end();
    if let Some(open_idx) = trimmed.rfind(" (") {
        if let Some(inner) = trimmed[open_idx + 2..].strip_suffix(')') {
            if !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit()) {
                return trimmed[..open_idx].trim_end();
            }
        }
    }
    trimmed
}

fn detect_syncthing_conflict(file_name: &str) -> Option<(String, Option<String>)> {
    let lower = file_name.to_ascii_lowercase();
    let idx = lower.find(".sync-conflict-")?;
    let prefix = &file_name[..idx];
    let after = &file_name[idx + ".sync-conflict-".len()..];
    let ext = after.rfind('.').map(|i| &after[i..]).unwrap_or("");
    let original = if !prefix.is_empty() {
        Some(format!("{prefix}{ext}"))
    } else {
        None
    };
    Some(("syncthing".to_string(), original))
}

fn detect_dropbox_conflict(file_name: &str) -> Option<(String, Option<String>)> {
    let (stem, ext) = split_file_stem_and_ext(file_name);
    let lower = stem.to_ascii_lowercase();
    let idx = lower.find("conflicted copy")?;
    let prefix = stem[..idx].trim_end();
    let base = prefix
        .rfind('(')
        .map(|i| stem[..i].trim_end())
        .unwrap_or(prefix);
    let original = if !base.is_empty() {
        Some(format!("{base}{ext}"))
    } else {
        None
    };
    Some(("dropbox".to_string(), original))
}

fn detect_generic_chinese_conflict(file_name: &str) -> Option<(String, Option<String>)> {
    let (stem, ext) = split_file_stem_and_ext(file_name);
    for marker in ["冲突副本", "冲突文件", "（冲突", "(冲突", "-冲突"] {
        if let Some(idx) = stem.find(marker) {
            let base = stem[..idx]
                .trim_end()
                .trim_end_matches(['(', '（', '-', '_', ' ']);
            let original = if !base.is_empty() {
                Some(format!("{base}{ext}"))
            } else {
                None
            };
            return Some(("generic".to_string(), original));
        }
    }
    let lower = stem.to_ascii_lowercase();
    for marker in [" (conflict", "(conflict"] {
        if let Some(idx) = lower.find(marker) {
            let base = stem[..idx].trim_end();
            let original = if !base.is_empty() {
                Some(format!("{base}{ext}"))
            } else {
                None
            };
            return Some(("generic".to_string(), original));
        }
    }
    None
}

fn detect_onedrive_conflict(
    file_name: &str,
    sibling_names_lower: &HashSet<String>,
) -> Option<(String, Option<String>)> {
    let (stem, ext) = split_file_stem_and_ext(file_name);
    let clean_stem = strip_optional_copy_counter(stem);
    let clean_lower = clean_stem.to_ascii_lowercase();

    for suffix in [" - copy", "-copy", "-副本", " - 副本"] {
        if let Some(base) = clean_lower
            .strip_suffix(suffix)
            .map(|_| clean_stem[..clean_stem.len() - suffix.len()].trim_end())
        {
            if !base.is_empty() {
                return Some(("onedrive".to_string(), Some(format!("{base}{ext}"))));
            }
        }
    }

    for (dash_idx, _) in clean_stem.match_indices('-') {
        if dash_idx == 0 || dash_idx + 1 >= clean_stem.len() {
            continue;
        }
        let base = clean_stem[..dash_idx].trim_end();
        let host = &clean_stem[dash_idx + 1..];
        if base.is_empty() || host.len() < 3 {
            continue;
        }
        let host_lower = host.to_ascii_lowercase();
        let is_known_host = ONEDRIVE_HOST_PREFIXES
            .iter()
            .any(|p| host_lower.starts_with(p))
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        let candidate_original = format!("{base}{ext}");
        let has_sibling = sibling_names_lower.contains(&candidate_original.to_ascii_lowercase());
        if is_known_host || (has_sibling && is_upper_alnum_host_token(host)) {
            return Some(("onedrive".to_string(), Some(candidate_original)));
        }
    }

    None
}

fn detect_icloud_conflict(
    file_name: &str,
    sibling_names_lower: &HashSet<String>,
) -> Option<(String, Option<String>)> {
    let (stem, ext) = split_file_stem_and_ext(file_name);
    let lower = stem.to_ascii_lowercase();
    if let Some(idx) = lower.find("(icloud") {
        let base = stem[..idx].trim_end();
        let original = if !base.is_empty() {
            Some(format!("{base}{ext}"))
        } else {
            None
        };
        return Some(("icloud".to_string(), original));
    }

    if let Some(space_idx) = stem.rfind(' ') {
        let base = &stem[..space_idx];
        let num_str = &stem[space_idx + 1..];
        if !base.is_empty()
            && !num_str.is_empty()
            && num_str.len() <= 2
            && num_str.bytes().all(|b| b.is_ascii_digit())
            && num_str.parse::<u32>().is_ok_and(|n| (2..=99).contains(&n))
        {
            let candidate_original = format!("{base}{ext}");
            if sibling_names_lower.contains(&candidate_original.to_ascii_lowercase()) {
                return Some(("icloud".to_string(), Some(candidate_original)));
            }
        }
    }
    None
}

fn classify_cloud_conflict_copy(
    file_name: &str,
    sibling_names_lower: &HashSet<String>,
) -> Option<(String, Option<String>)> {
    detect_syncthing_conflict(file_name)
        .or_else(|| detect_dropbox_conflict(file_name))
        .or_else(|| detect_generic_chinese_conflict(file_name))
        .or_else(|| detect_onedrive_conflict(file_name, sibling_names_lower))
        .or_else(|| detect_icloud_conflict(file_name, sibling_names_lower))
}

fn is_ignored_scan_dir(name: &str) -> bool {
    CONFLICT_SCAN_IGNORED_DIRS
        .iter()
        .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

fn to_posix_rel(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 纯只读嗅探项目内云盘同步冲突副本（绝不删除或修改任何磁盘文件）。
pub(crate) fn do_scan_cloud_conflict_copies(
    project_path: &str,
) -> Result<CloudConflictScanResult, String> {
    let root = validate_project_root_dir(project_path, fs_scope::Access::Read)?;
    type ScannedDirFileEntry = (PathBuf, String, u64, Option<u64>);
    let mut files_by_dir: HashMap<PathBuf, Vec<ScannedDirFileEntry>> = HashMap::new();
    let mut scanned_files: usize = 0;
    let mut truncated = false;

    let walker = WalkDir::new(&root)
        .max_depth(MAX_CONFLICT_SCAN_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let Ok(meta) = fs::symlink_metadata(entry.path()) else {
                return false;
            };
            if metadata_is_symlink_or_reparse_point(&meta) {
                return false;
            }
            if meta.is_dir() {
                let name = entry.file_name().to_str().unwrap_or("");
                return !is_ignored_scan_dir(name);
            }
            true
        });

    for entry_res in walker {
        let Ok(entry) = entry_res else {
            continue;
        };
        if entry.depth() == 0 || !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(path) else {
            continue;
        };
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        scanned_files += 1;
        if scanned_files > MAX_CONFLICT_SCAN_FILES {
            scanned_files = MAX_CONFLICT_SCAN_FILES;
            truncated = true;
            break;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let parent = path.parent().unwrap_or(&root).to_path_buf();
        files_by_dir.entry(parent).or_default().push((
            path.to_path_buf(),
            file_name.to_string(),
            meta.len(),
            metadata_mtime_ms(&meta),
        ));
    }

    let mut conflicts = Vec::new();
    for (dir, items) in files_by_dir {
        let sibling_lower: HashSet<String> = items
            .iter()
            .map(|(_, name, _, _)| name.to_ascii_lowercase())
            .collect();
        for (abs_path, file_name, size_bytes, modified_at_ms) in items {
            let Some((provider, orig_name)) =
                classify_cloud_conflict_copy(&file_name, &sibling_lower)
            else {
                continue;
            };
            let Some(rel_path) = to_posix_rel(&root, &abs_path) else {
                continue;
            };
            let suspected_original_rel_path =
                orig_name.and_then(|name| to_posix_rel(&root, &dir.join(name)));
            conflicts.push(CloudConflictCopy {
                rel_path,
                file_name,
                provider,
                suspected_original_rel_path,
                size_bytes,
                modified_at_ms,
            });
        }
    }

    conflicts.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(CloudConflictScanResult {
        conflicts,
        scanned_files,
        truncated,
    })
}

// ── Tauri IPC Commands (all panic_guard + app_lock guarded) ─────────────────

#[tauri::command]
pub async fn crash_recovery_write(
    project_path: String,
    target_rel_path: String,
    content: String,
    base_mtime_ms: Option<u64>,
) -> Result<CrashRecoveryWriteResult, String> {
    run_guarded_async("crash_recovery_write", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_scope_guarded_blocking("crash_recovery_write", move || {
            do_crash_recovery_write(&project_path, &target_rel_path, &content, base_mtime_ms)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn crash_recovery_list(project_path: String) -> Result<CrashRecoveryListResult, String> {
    run_guarded_async("crash_recovery_list", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_scope_guarded_blocking("crash_recovery_list", move || {
            do_crash_recovery_list(&project_path)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn crash_recovery_clear(
    project_path: String,
    target_rel_path: Option<String>,
    entry_id: Option<String>,
) -> Result<CrashRecoveryClearResult, String> {
    run_guarded_async("crash_recovery_clear", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_scope_guarded_blocking("crash_recovery_clear", move || {
            do_crash_recovery_clear(
                &project_path,
                target_rel_path.as_deref(),
                entry_id.as_deref(),
            )
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn scan_cloud_conflict_copies(
    project_path: String,
) -> Result<CloudConflictScanResult, String> {
    run_guarded_async("scan_cloud_conflict_copies", async move {
        crate::app_lock::require_unlocked_async().await?;
        run_scope_guarded_blocking("scan_cloud_conflict_copies", move || {
            do_scan_cloud_conflict_copies(&project_path)
        })
        .await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    static TEST_SESSION_LOCK_MUTEX: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn make_test_project() -> tempfile::TempDir {
        let dir = tempdir().expect("create tempdir");
        fs::create_dir_all(dir.path().join("QM/chapters")).expect("create chapters dir");
        fs::create_dir_all(dir.path().join(".novel")).expect("create .novel dir");
        dir
    }

    #[test]
    fn native_try_lock_acquires_degrades_non_blocking_when_held_and_releases_on_drop() {
        let dir = make_test_project();

        let (handle1, notice1) =
            try_acquire_workspace_lock_raw(dir.path()).expect("first try_lock call should succeed");
        assert!(notice1.acquired, "first holder should acquire lock");
        assert!(notice1.warning.is_none());
        let handle1 = handle1.expect("first handle should be Some");
        assert!(handle1.lock_path().exists());

        // 第二个独立句柄尝试加锁：必须非阻塞降级（Ok + acquired: false + warning），绝不返回 Err 阻断！
        let (handle2, notice2) = try_acquire_workspace_lock_raw(dir.path())
            .expect("contended try_lock must degrade non-blocking instead of returning Err");
        assert!(handle2.is_none(), "contended lock should not hold handle");
        assert!(
            !notice2.acquired,
            "contended lock should report acquired=false"
        );
        assert!(
            notice2
                .warning
                .as_deref()
                .is_some_and(|w| w.contains("另一实例")),
            "expected non-blocking warning banner message, got: {:?}",
            notice2.warning
        );

        // Drop 后释放锁，后续实例可重新获取
        drop(handle1);
        let (handle3, notice3) = try_acquire_workspace_lock_raw(dir.path())
            .expect("reacquire after drop should succeed");
        assert!(notice3.acquired);
        assert!(handle3.is_some());
    }

    #[test]
    fn session_workspace_lock_is_idempotent_within_same_process() {
        let _guard = TEST_SESSION_LOCK_MUTEX.blocking_lock();
        let dir = make_test_project();
        let n1 = ensure_session_workspace_lock(dir.path()).expect("first session lock");
        assert!(n1.acquired);
        let n2 = ensure_session_workspace_lock(dir.path()).expect("second session lock");
        assert!(n2.acquired);
        assert!(release_session_workspace_lock(dir.path()));
    }

    #[test]
    fn session_workspace_lock_releases_previous_project_on_switch() {
        let _guard = TEST_SESSION_LOCK_MUTEX.blocking_lock();
        let dir_a = make_test_project();
        let dir_b = make_test_project();
        let path_a = dir_a.path().to_path_buf();

        // 1. 打开项目 A 获锁
        let notice_a = ensure_session_workspace_lock(&path_a).expect("lock project A");
        assert!(notice_a.acquired);
        let (contend_a, contend_notice_a) =
            try_acquire_workspace_lock_raw(&path_a).expect("contend A should degrade");
        assert!(contend_a.is_none());
        assert!(!contend_notice_a.acquired);

        // 2. 切换打开项目 B：项目 A 锁句柄必须自动释放，项目 B 持有独占锁
        let notice_b = ensure_session_workspace_lock(dir_b.path()).expect("lock project B");
        assert!(notice_b.acquired);

        // 3. 验证项目 A 可独立重新 try_lock 成功，且锁文件与目录可顺利删除（无 OS 句柄残留）
        let (reacquired_a, reacquired_notice_a) =
            try_acquire_workspace_lock_raw(&path_a).expect("reacquire A after switch");
        assert!(
            reacquired_notice_a.acquired,
            "project A lock must be released on switch"
        );
        drop(reacquired_a);
        let lock_file_a = path_a.join(".novel/.workspace.lock");
        fs::remove_file(&lock_file_a).expect("project A lock file must be removable");
        fs::remove_dir_all(&path_a).expect("project A directory must be removable");

        // 4. 验证项目 B 仍持有独占锁
        let (contend_b, contend_notice_b) =
            try_acquire_workspace_lock_raw(dir_b.path()).expect("contend B should degrade");
        assert!(contend_b.is_none());
        assert!(!contend_notice_b.acquired);

        assert!(release_session_workspace_lock(dir_b.path()));
    }

    #[test]
    fn crash_recovery_write_list_clear_roundtrip_and_newer_detection() {
        let _guard = TEST_SESSION_LOCK_MUTEX.blocking_lock();
        let dir = make_test_project();
        let proj = dir.path().to_string_lossy().to_string();
        let chapter_path = dir.path().join("QM/chapters/ch1.md");
        fs::write(&chapter_path, "磁盘旧正文").expect("write chapter");
        let disk_mtime = metadata_mtime_ms(&fs::metadata(&chapter_path).unwrap());

        let written = do_crash_recovery_write(
            &proj,
            "QM/chapters/ch1.md",
            "崩溃前未保存的热稿正文\n第二行",
            disk_mtime,
        )
        .expect("write recovery");
        assert!(written.recovery_file_path.ends_with(".tmp"));
        assert!(!written.recovery_file_path.ends_with(".json"));
        assert!(dir.path().join(&written.recovery_file_path).exists());

        // 列出恢复日志：应识别为比磁盘更新，且携带磁盘对比内容和工作区锁状态
        let listed = do_crash_recovery_list(&proj).expect("list recovery");
        assert!(listed.workspace_lock.acquired);
        assert_eq!(listed.entries.len(), 1);
        let entry = &listed.entries[0];
        assert_eq!(entry.entry_id, written.entry_id);
        assert_eq!(entry.target_rel_path, "QM/chapters/ch1.md");
        assert_eq!(entry.content, "崩溃前未保存的热稿正文\n第二行");
        assert_eq!(entry.disk_content.as_deref(), Some("磁盘旧正文"));
        assert!(entry.is_newer_than_disk);

        // 磁盘文件已同步为相同内容时，is_newer_than_disk 应为 false
        fs::write(&chapter_path, "崩溃前未保存的热稿正文\n第二行").expect("sync chapter");
        let listed_same = do_crash_recovery_list(&proj).expect("list recovery same");
        assert!(!listed_same.entries[0].is_newer_than_disk);

        // 清理单条
        let cleared =
            do_crash_recovery_clear(&proj, Some("QM/chapters/ch1.md"), None).expect("clear one");
        assert_eq!(cleared.removed_count, 1);
        assert_eq!(cleared.removed_ids, vec![written.entry_id]);
        assert!(!dir.path().join(&written.recovery_file_path).exists());
        // 正式章节文件不受任何影响
        assert_eq!(
            fs::read_to_string(&chapter_path).unwrap(),
            "崩溃前未保存的热稿正文\n第二行"
        );
        let _ = release_session_workspace_lock(dir.path());
    }

    #[test]
    fn crash_recovery_skips_corrupted_envelope_and_clears_all() {
        let _guard = TEST_SESSION_LOCK_MUTEX.blocking_lock();
        let dir = make_test_project();
        let proj = dir.path().to_string_lossy().to_string();
        let recovery_dir = dir.path().join(".novel/.crash-recovery");
        fs::create_dir_all(&recovery_dir).expect("mkdir");
        let corrupted_id = "0123456789abcdef01234567";
        fs::write(
            recovery_dir.join(format!("{corrupted_id}.tmp")),
            "NIKO_CRASH_RECOVERY_V1\ntarget_rel_path: QM/chapters/x.md\nupdated_at_ms: 100\nbase_mtime_ms: none\ncontent_sha256: 0000000000000000000000000000000000000000000000000000000000000000\n---BODY---\ntampered",
        )
        .expect("write corrupted");

        let w1 = do_crash_recovery_write(&proj, "QM/chapters/a.md", "A", None).expect("w1");
        let w2 = do_crash_recovery_write(&proj, "QM/chapters/b.md", "B", None).expect("w2");

        let listed = do_crash_recovery_list(&proj).expect("list");
        assert_eq!(listed.entries.len(), 2, "corrupted file must be skipped");

        let cleared_all = do_crash_recovery_clear(&proj, None, None).expect("clear all");
        assert_eq!(cleared_all.removed_count, 3);
        assert!(cleared_all.removed_ids.contains(&w1.entry_id));
        assert!(cleared_all.removed_ids.contains(&w2.entry_id));
        let _ = release_session_workspace_lock(dir.path());
    }

    #[test]
    fn crash_recovery_rejects_traversal_reserved_dirs_and_out_of_scope_paths() {
        let dir = make_test_project();
        let proj = dir.path().to_string_lossy().to_string();

        assert!(do_crash_recovery_write(&proj, "../escape.md", "x", None).is_err());
        assert!(do_crash_recovery_write(&proj, "/abs/path.md", "x", None).is_err());
        assert!(do_crash_recovery_write(&proj, ".novel/status.json", "x", None).is_err());
        assert!(do_crash_recovery_write(&proj, ".git/config", "x", None).is_err());
        assert!(do_crash_recovery_write(&proj, "QM/chapters/a\0b.md", "x", None).is_err());
        assert!(do_crash_recovery_clear(&proj, None, Some("../bad")).is_err());

        // 严格无 temp_dir 放行下拒绝未注册目录
        fs_scope::with_test_scope_override(true, None, || {
            let err = do_crash_recovery_write(&proj, "QM/chapters/ch1.md", "x", None)
                .expect_err("unregistered project root must be denied by fs_scope");
            assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
        });
    }

    #[test]
    fn scan_cloud_conflict_copies_detects_all_providers_without_false_positives_or_deletion() {
        let dir = make_test_project();
        let chapters = dir.path().join("QM/chapters");
        fs::write(chapters.join("第1章-暗夜.md"), "normal").unwrap();
        fs::write(chapters.join("第2章.md"), "normal").unwrap();
        fs::write(
            chapters.join("第2章-DESKTOP-AB12CD3.md"),
            "onedrive conflict",
        )
        .unwrap();
        fs::write(
            chapters.join("第2章 (PC's conflicted copy 2026-12-30).md"),
            "dropbox conflict",
        )
        .unwrap();
        fs::write(chapters.join("第2章 2.md"), "icloud conflict").unwrap();
        fs::write(
            chapters.join("第2章.sync-conflict-20261230-101500-ABCDEFG.md"),
            "syncthing conflict",
        )
        .unwrap();
        fs::write(chapters.join("第2章（冲突副本）.md"), "cn cloud conflict").unwrap();
        // 独立无原文件的 `Act 2.md` 不应误报为 iCloud 冲突
        fs::write(chapters.join("Act 2.md"), "standalone").unwrap();
        // `.novel` 内部目录应跳过
        fs::write(
            dir.path().join(".novel/ignored-DESKTOP-AB12CD3.tmp"),
            "ignored",
        )
        .unwrap();

        let proj = dir.path().to_string_lossy().to_string();
        let scan = do_scan_cloud_conflict_copies(&proj).expect("scan should succeed");
        assert!(!scan.truncated);
        assert_eq!(scan.conflicts.len(), 5, "conflicts: {:?}", scan.conflicts);

        let providers: HashSet<&str> = scan.conflicts.iter().map(|c| c.provider.as_str()).collect();
        assert!(providers.contains("onedrive"));
        assert!(providers.contains("dropbox"));
        assert!(providers.contains("icloud"));
        assert!(providers.contains("syncthing"));
        assert!(providers.contains("generic"));

        // 只读硬不变量：所有冲突副本必须原封不动留在磁盘
        assert!(chapters.join("第2章-DESKTOP-AB12CD3.md").exists());
        assert!(chapters
            .join("第2章 (PC's conflicted copy 2026-12-30).md")
            .exists());
        assert!(chapters.join("第2章 2.md").exists());
        assert!(chapters
            .join("第2章.sync-conflict-20261230-101500-ABCDEFG.md")
            .exists());
        assert!(chapters.join("第2章（冲突副本）.md").exists());
    }

    #[tokio::test]
    async fn async_commands_enforce_app_lock_and_execute_when_unlocked() {
        let _guard = TEST_SESSION_LOCK_MUTEX.lock().await;
        let dir = make_test_project();
        let proj = dir.path().to_string_lossy().to_string();

        // 锁定态全部 fail-closed
        {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            assert!(crash_recovery_write(
                proj.clone(),
                "QM/chapters/ch1.md".into(),
                "body".into(),
                None
            )
            .await
            .is_err());
            assert!(crash_recovery_list(proj.clone()).await.is_err());
            assert!(crash_recovery_clear(proj.clone(), None, None)
                .await
                .is_err());
            assert!(scan_cloud_conflict_copies(proj.clone()).await.is_err());
        }

        // 解锁态正常执行
        crate::app_lock::__set_unlocked_for_test(true);
        let w = crash_recovery_write(
            proj.clone(),
            "QM/chapters/ch1.md".into(),
            "async body".into(),
            None,
        )
        .await
        .expect("async write");
        let list = crash_recovery_list(proj.clone()).await.expect("async list");
        assert_eq!(list.entries.len(), 1);
        let scan = scan_cloud_conflict_copies(proj.clone())
            .await
            .expect("async scan");
        assert!(scan.conflicts.is_empty());
        let cleared = crash_recovery_clear(proj.clone(), None, Some(w.entry_id))
            .await
            .expect("async clear");
        assert_eq!(cleared.removed_count, 1);
        let _ = release_session_workspace_lock(dir.path());
    }

    #[test]
    fn session_workspace_lock_handles_concurrent_first_acquisition_without_toctou() {
        let _guard = TEST_SESSION_LOCK_MUTEX.blocking_lock();
        let dir = make_test_project();
        let _ = release_session_workspace_lock(dir.path());
        let worker_count = 8;
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(worker_count));
        let root = std::sync::Arc::new(dir.path().to_path_buf());

        let handles: Vec<_> = (0..worker_count)
            .map(|_| {
                let b = std::sync::Arc::clone(&barrier);
                let r = std::sync::Arc::clone(&root);
                std::thread::spawn(move || {
                    b.wait();
                    ensure_session_workspace_lock(&r)
                })
            })
            .collect();

        for handle in handles {
            let notice = handle
                .join()
                .expect("worker thread should not panic")
                .expect("ensure_session_workspace_lock should succeed");
            assert!(
                notice.acquired,
                "concurrent same-process lock must not self-contend: {:?}",
                notice
            );
            assert!(notice.warning.is_none());
        }
        assert!(release_session_workspace_lock(dir.path()));
    }

    #[test]
    fn crash_recovery_rejects_stale_snapshot_when_disk_advanced_past_base_mtime() {
        let parsed = ParsedRecoveryEnvelope {
            target_rel_path: "QM/chapters/ch1.md".to_string(),
            updated_at_ms: 5_000,
            base_mtime_ms: Some(1_000),
            content_sha256: compute_sha256_hex(b"stale buffer"),
            content: "stale buffer".to_string(),
        };
        // 磁盘已推进到 2_000 > base_mtime_ms(1_000)，即使延迟写入的 updated_at_ms(5_000) 更大也不得覆盖
        assert!(!is_recovery_newer_than_disk(
            &parsed,
            Some(2_000),
            Some("newly saved disk text")
        ));
        // 磁盘仍停留在基线 1_000 且正文不同 -> 真实崩溃热稿，必须提示恢复
        assert!(is_recovery_newer_than_disk(
            &parsed,
            Some(1_000),
            Some("original disk text")
        ));
    }
}
