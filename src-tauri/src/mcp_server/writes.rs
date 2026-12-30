// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 直写快照与回滚（方案 `d23eb1df` P3 安全网）。
//!
//! ## 为什么需要它
//!
//! P3 把 C-002 从「外部产物必须先进 Draft 域」修订为「外部直写必须**留痕且可回滚**」。
//! 事前拦截换成了事后追责，那么「事后能不能真的退回去」就是这条修订能否成立的
//! 全部前提——没有快照的直写权限等于把书稿置于不可恢复状态。
//!
//! ## 落点与格式
//!
//! 每个快照是 `.novel/snapshots/` 下的**一对**文件：
//! - `<id>.snap` —— 目标文件的原始字节，一个字节都不动（回滚要逐字节一致）；
//! - `<id>.meta.json` —— `{id, target, existed, hash, ts_ms, ts}`。
//!
//! 为什么不用单文件 JSON 内嵌内容：那需要 base64 编码，而 base64 往返是"逐字节
//! 一致"这条验收最容易悄悄破掉的地方（换行、BOM、非 UTF-8 字节）。原始字节单独
//! 存一份，回滚就是把 `<id>.snap` 复制回去，没有编码环节可出错。
//!
//! `existed=false` 表示快照时目标**还不存在**（新建文件）。回滚这种快照的正确
//! 动作是**删掉**目标文件，而不是写一个空文件——写空文件会留下一个 0 字节的
//! 章节，看起来像回滚成功了。
//!
//! ## 保留策略
//!
//! 最多 50 个且最多 7 天，先到者为准；**但永远保留最新的那一个**。最后半句是
//! 硬约束：「不得自动删到无法回滚最近一次」。所以哪怕最新快照已经放了 8 天，
//! 也留着——宁可多占一份磁盘，也不能让用户刚被写坏的文件没有退路。

use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};

use crate::canon::write_authority::{
    classify_target, may_write, requires_snapshot, WriteDecision, WriteSource,
};
use crate::commands::file_sync_store::WriteOrigin;
use crate::commands::fs::{write_atomic_physical_bytes, KNOWLEDGE_DIR};
use crate::commands::fs_atomic_batch::write_atomic_physical_bytes_with_origin;
use crate::err_ctx::{
    lock_recover, rwlock_read_recover, rwlock_write_recover, OptionCtxExt, ResultCtxExt,
};

/// 快照目录（项目相对）。
pub const SNAPSHOTS_DIR: &str = ".novel/snapshots";

/// 保留上限：最多这么多个。
pub const MAX_SNAPSHOTS: usize = 50;

/// 保留上限：最多这么久（秒）。
pub const MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;

/// 快照年龄巡检最小间隔（毫秒）：快照数未超上限且上次巡检距今不足 60 秒时跳过全量元数据读取。
const PRUNE_AGE_SWEEP_INTERVAL_MS: u64 = 60_000;

/// 快照生命周期读写锁：与 `FILE_MUTATION_LOCK` 保持严格锁序 `FILE_MUTATION_LOCK -> SNAPSHOT_PRUNE_LOCK`；
/// `create_snapshot`/`restore_snapshot`/`list_snapshots` 持共享读锁，`prune_snapshots` 持独占写锁。
static SNAPSHOT_PRUNE_LOCK: RwLock<()> = RwLock::new(());

/// 按规范项目根目录记录最近一次全量年龄巡检时间戳。
static LAST_AGE_SWEEP_BY_PROJECT: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();

fn last_age_sweep_map() -> &'static Mutex<HashMap<PathBuf, u64>> {
    LAST_AGE_SWEEP_BY_PROJECT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 一个快照的引用（写进审计行的 `snapshot_ref`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRef {
    /// 快照 id（`snap_<ms>_<rand>`），同时是文件名前缀。
    pub id: String,
    /// 快照时的物理目标路径（保留 Windows 长路径前缀与分隔符）。
    pub target: String,
    /// 快照时目标是否存在。`false` = 新建文件，回滚要删除。
    pub existed: bool,
    /// 快照内容的 sha256（十六进制）。
    pub hash: String,
}

impl SnapshotRef {
    /// 审计行里的形态：`snap_...`（`id` 本身）。
    ///
    /// 只放 id 而不是完整路径：审计是 append-only 的，路径会随项目搬家失效，
    /// id 不会——回滚时按 id 在快照目录里找。
    pub fn audit_ref(&self) -> &str {
        &self.id
    }
}

/// sha256 十六进制（与 `mcp_server::tools` 的哈希口径一致）。
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn snapshots_dir(project: &Path) -> PathBuf {
    project.join(".novel").join("snapshots")
}

fn meta_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.meta.json"))
}

fn body_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.snap"))
}

pub(super) fn canonical_project(project: &Path) -> Result<PathBuf, String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(project);
    if crate::agent_gate_policy::is_symlink_or_reparse_point(&normalized) {
        return Err(format!(
            "活动项目根目录不可为符号链接或重解析点：{}",
            project.display()
        ));
    }
    let root = fs::canonicalize(&normalized).ctx_path("无法解析活动项目目录", project)?;
    if !root.is_dir() {
        return Err(format!("活动项目不是目录：{}", root.display()));
    }
    Ok(root)
}

/// 只把真正缺失的后缀补回已解析的祖先；悬空链接或无法访问的祖先不是缺失路径。
fn resolve_existing_ancestor(path: &Path) -> Result<PathBuf, String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    let mut existing = normalized.as_path();
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(existing) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                    && !crate::agent_gate_policy::is_os_canonical_system_symlink(existing)
                {
                    return Err(format!(
                        "路径含符号链接或重解析点，禁止访问：{}",
                        existing.display()
                    ));
                }
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return Err(format!("找不到 {} 的现存祖先: {e}", path.display()));
                };
                missing.push(name);
                existing = parent;
            }
            Err(e) => return Err(format!("无法检查路径 {}: {e}", existing.display())),
        }
    }
    let mut resolved = fs::canonicalize(existing).ctx_path("无法解析路径", existing)?;
    if !missing.is_empty() && !resolved.is_dir() {
        return Err(format!("路径祖先不是目录：{}", resolved.display()));
    }
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

fn require_regular_file_if_present(path: &Path) -> Result<(), String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    match fs::symlink_metadata(&normalized) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            Err(format!("路径是符号链接或重解析点：{}", path.display()))
        }
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => Err(format!("不是普通文件：{}", path.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("无法检查文件 {}: {e}", path.display())),
    }
}

/// 当绝对路径 `candidate` 的某级祖先因系统别名或父目录软链而不同于规范项目根 `root` 时
/// （例如 macOS `/var -> /private/var`），将其重基到 `root` 之下，使后续逐段检查继续生效；
/// 若命中的祖先本身即是受禁符号链接/重解析点，则保留原路径交由守卫拒绝。
fn rebase_onto_canonical_root(root: &Path, candidate: &Path) -> PathBuf {
    if !candidate.is_absolute()
        || crate::agent_gate_policy::strip_path_under_root(root, candidate).is_some()
    {
        return candidate.to_path_buf();
    }
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(candidate);
    let ancestors: Vec<&Path> = normalized.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        if fs::canonicalize(ancestor).ok().as_deref() == Some(root) {
            if crate::agent_gate_policy::is_symlink_or_reparse_point(ancestor)
                && !crate::agent_gate_policy::is_os_canonical_system_symlink(ancestor)
            {
                return candidate.to_path_buf();
            }
            if let Ok(rel) = normalized.strip_prefix(ancestor) {
                return root.join(rel);
            }
            return candidate.to_path_buf();
        }
    }
    candidate.to_path_buf()
}

/// `root` 是活动项目的规范路径。权限仅来自项目内的实际章节/记忆根和既有矩阵。
pub(super) fn resolve_external_truth_target(root: &Path, target: &Path) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let has_windows_half_relative = !target.is_absolute()
        && (target.has_root() || matches!(target.components().next(), Some(Component::Prefix(_))));
    #[cfg(not(windows))]
    let has_windows_half_relative = false;
    if target.as_os_str().is_empty()
        || has_windows_half_relative
        || target.components().any(|part| match part {
            Component::ParentDir => true,
            // Windows 数据流不是独立的章节/记忆文件。
            #[cfg(windows)]
            Component::Normal(name) => name.to_string_lossy().contains(':'),
            _ => false,
        })
    {
        return Err(format!("非法直写路径：{}", target.display()));
    }
    let candidate = if target.is_absolute() {
        target.to_path_buf()
    } else {
        root.join(target)
    };
    let candidate = rebase_onto_canonical_root(root, &candidate);
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, &candidate).ctx_sep_fmt(
        format_args!(
            "目标实际路径不在活动项目内或含符号链接/重解析点（{}）",
            target.display()
        ),
        "：",
    )?;
    let actual = resolve_existing_ancestor(&candidate).ctx_sep_fmt(
        format_args!("目标实际路径不在活动项目内（{}）", target.display()),
        "：",
    )?;
    let relative = actual.strip_prefix(root).ok().ok_or_fmt(format_args!(
        "目标实际路径不在活动项目内：{}",
        target.display()
    ))?;
    let matches_component = |component: Option<Component<'_>>, expected: &str| {
        let expected = std::ffi::OsStr::new(expected);
        #[cfg(windows)]
        {
            matches!(component, Some(Component::Normal(name)) if
                name == expected || name.eq_ignore_ascii_case(expected))
        }
        #[cfg(not(windows))]
        {
            matches!(component, Some(Component::Normal(name)) if name == expected)
        }
    };
    let mut parts = relative.components();
    let in_knowledge_dir = matches_component(parts.next(), KNOWLEDGE_DIR);
    let surface = parts.next();
    let in_truth_root =
        matches_component(surface, "chapters") || matches_component(surface, "memory");
    let source = WriteSource::ExternalAgent;
    if !in_knowledge_dir
        || !in_truth_root
        || parts.next().is_none()
        || may_write(source, relative) != WriteDecision::Allow
        || !requires_snapshot(source, classify_target(relative))
    {
        return Err(format!(
            "写入被权限范围拒绝：目标不在活动项目实际的 QM/chapters 或 QM/memory 真源面：{}",
            target.display()
        ));
    }
    require_regular_file_if_present(&actual)?;
    Ok(actual)
}

#[cfg(windows)]
fn same_anchored_path(a: &Path, b: &Path) -> bool {
    let mut ca = a.components();
    let mut cb = b.components();
    loop {
        match (ca.next(), cb.next()) {
            (None, None) => return true,
            (Some(Component::Prefix(pa)), Some(Component::Prefix(pb))) => {
                if !pa.as_os_str().eq_ignore_ascii_case(pb.as_os_str()) {
                    return false;
                }
            }
            (Some(Component::RootDir), Some(Component::RootDir))
            | (Some(Component::CurDir), Some(Component::CurDir))
            | (Some(Component::ParentDir), Some(Component::ParentDir)) => {}
            (Some(Component::Normal(sa)), Some(Component::Normal(sb))) => {
                if !sa.eq_ignore_ascii_case(sb) {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

#[cfg(not(windows))]
fn same_anchored_path(a: &Path, b: &Path) -> bool {
    a == b
}

/// 快照和 P3 审计只允许在规范项目根下的固定位置，不接受重定向。
fn anchored_state_path(root: &Path, path: &Path) -> Result<PathBuf, String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, path).ctx_sep_fmt(
        format_args!("项目状态路径不可重定向（{}）", path.display()),
        "：",
    )?;
    let resolved = resolve_existing_ancestor(path).ctx_sep_fmt(
        format_args!("项目状态路径不可重定向（{}）", path.display()),
        "：",
    )?;
    if !same_anchored_path(resolved.as_path(), path) {
        return Err(format!("项目状态路径不可重定向：{}", path.display()));
    }
    Ok(resolved)
}

fn state_file(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let path = anchored_state_path(root, path)?;
    require_regular_file_if_present(&path)?;
    Ok(path)
}

pub(super) fn external_audit_path(project: &Path) -> Result<PathBuf, String> {
    let root = canonical_project(project)?;
    state_file(
        &root,
        &root
            .join(".novel")
            .join("audit")
            .join("external-writes.jsonl"),
    )
}

fn valid_snapshot_id(id: &str) -> bool {
    id.strip_prefix("snap_").is_some_and(|suffix| {
        !suffix.is_empty()
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    })
}

fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64 && hash.as_bytes().iter().all(u8::is_ascii_hexdigit)
}

fn write_new_snapshot_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .ctx_path("无法创建快照文件", path)?;
    let result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    finalize_snapshot_write(path, result)
}

fn finalize_snapshot_write(path: &Path, result: std::io::Result<()>) -> Result<(), String> {
    match result {
        Ok(()) => Ok(()),
        Err(e) => {
            let mut message = format!("无法写入或同步快照文件 {}: {e}", path.display());
            if let Err(cleanup) = fs::remove_file(path) {
                message.push_str(&format!("；清理未完成快照文件失败: {cleanup}"));
            }
            Err(message)
        }
    }
}

fn write_snapshot_pair(
    dir: &Path,
    id: &str,
    bytes: &[u8],
    meta_text: &str,
    write_meta: impl FnOnce(&Path, &[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let body = body_path(dir, id);
    write_new_snapshot_file(&body, bytes)?;
    // 元数据采用临时文件 + fsync + rename 原子落盘，避免并发列举读到半写 JSON。
    if let Err(e) = write_meta(&meta_path(dir, id), meta_text.as_bytes()) {
        return Err(match fs::remove_file(&body) {
            Ok(()) => e,
            Err(cleanup) => format!("{e}；清理未完成快照内容失败: {cleanup}"),
        });
    }
    Ok(())
}

/// #120.1: MCP 外部直写专用原子落盘入口——使用 `WriteOrigin::ExternalMcp`，确保不抑制 UI `file-sync://changed` 刷新。
pub(crate) fn write_external_mcp_target_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    write_atomic_physical_bytes_with_origin(target, bytes, WriteOrigin::ExternalMcp)
}

/// 为一个目标文件建立快照。
///
/// 目标不存在时仍会建快照（`existed=false`）——这很重要：新建文件的回滚动作是
/// 删除，而"删除"这个动作本身也需要有记录才知道该删什么。
pub fn create_snapshot(project: &Path, target: &Path) -> Result<SnapshotRef, String> {
    let _snap_guard = rwlock_read_recover(&SNAPSHOT_PRUNE_LOCK);
    let root = canonical_project(project)?;
    let dir = anchored_state_path(&root, &snapshots_dir(&root))?;
    fs::create_dir_all(&dir).ctx_path("无法创建快照目录", &dir)?;
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(target, Some(&root))?;
    require_regular_file_if_present(target)?;
    let target_text = target.to_str().ok_or_fmt(format_args!(
        "快照目标无法无损记录为文本：{}",
        target.display()
    ))?;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let id = format!("snap_{now}_{}", short_rand());

    let (bytes, existed) = match fs::read(target) {
        Ok(bytes) => (bytes, true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(e) => {
            return Err(format!(
                "读取目标失败，无法建立快照（{}）: {e}；为安全起见本次写入未执行",
                target.display()
            ))
        }
    };
    let hash = sha256_hex(&bytes);

    // 先写内容再写 meta：反过来会出现"有 meta 没内容"的半个快照，
    // 而回滚时按 meta 去找内容就会炸。
    let meta = serde_json::json!({
        "id": id,
        "target": target_text,
        "existed": existed,
        "hash": hash,
        "ts_ms": now,
        "ts": chrono::Utc::now().to_rfc3339(),
    });
    let meta_text = serde_json::to_string_pretty(&meta).ctx("快照元数据序列化失败")?;
    write_snapshot_pair(&dir, &id, &bytes, &meta_text, write_atomic_physical_bytes)?;

    Ok(SnapshotRef {
        id,
        target: target_text.to_owned(),
        existed,
        hash,
    })
}

#[derive(serde::Deserialize)]
struct SnapshotMetadata {
    id: String,
    target: String,
    existed: bool,
    hash: String,
}

/// 按审计绑定的身份还原快照，仅在目标仍持有该次写入的字节时修改，且验证回读。
/// 读校验与替换/删除是分开的系统调用，不构成跨进程 CAS。
pub fn restore_snapshot(
    project: &Path,
    snapshot_id: &str,
    audited_target: &Path,
    expected_before_hash: &str,
    expected_written_hash: &str,
) -> Result<RestoredSnapshot, String> {
    if !valid_snapshot_id(snapshot_id) {
        return Err("非法快照 id".into());
    }
    if !valid_sha256(expected_written_hash)
        || (expected_before_hash != "absent" && !valid_sha256(expected_before_hash))
    {
        return Err("审计缺少有效的写入前后哈希，拒绝回滚".into());
    }

    let _snap_guard = rwlock_read_recover(&SNAPSHOT_PRUNE_LOCK);
    let root = canonical_project(project)?;
    let dir = anchored_state_path(&root, &snapshots_dir(&root))?;
    let meta_file = state_file(&root, &meta_path(&dir, snapshot_id))?;
    let meta_text = fs::read_to_string(&meta_file).ctx_fmt(format_args!(
        "找不到快照 {}（{}）",
        snapshot_id,
        meta_file.display()
    ))?;
    let meta: SnapshotMetadata =
        serde_json::from_str(&meta_text).ctx_fmt(format_args!("快照元数据损坏 {snapshot_id}"))?;
    if meta.id != snapshot_id || !valid_sha256(&meta.hash) {
        return Err(format!("快照 {snapshot_id} 的元数据 id 或 hash 无效"));
    }

    let target = resolve_external_truth_target(&root, audited_target)?;
    let snapshot_target = resolve_external_truth_target(&root, Path::new(&meta.target))?;
    if target != snapshot_target {
        return Err(format!(
            "快照 {snapshot_id} 的目标与审计目标不一致，拒绝回滚"
        ));
    }
    let target_text = target.to_str().ok_or_fmt(format_args!(
        "回滚目标无法无损记录为文本：{}",
        target.display()
    ))?;

    let body = state_file(&root, &body_path(&dir, snapshot_id))?;
    let bytes = fs::read(&body).ctx_fmt(format_args!(
        "快照 {} 的内容文件缺失或不可读（{}）",
        snapshot_id,
        body.display()
    ))?;
    let actual = sha256_hex(&bytes);
    if !actual.eq_ignore_ascii_case(&meta.hash) {
        return Err(format!(
            "快照 {snapshot_id} 自身已损坏（记录 hash {}，实际 {actual}），拒绝用它回滚",
            meta.hash
        ));
    }
    let original_matches = if meta.existed {
        actual.eq_ignore_ascii_case(expected_before_hash)
    } else {
        expected_before_hash == "absent" && bytes.is_empty()
    };
    if !original_matches {
        return Err(format!(
            "快照 {snapshot_id} 的原始内容身份与审计不一致，拒绝回滚"
        ));
    }

    let current = fs::read(&target).ctx_fmt(format_args!(
        "回滚冲突：目标 {} 不存在或无法回读",
        target.display()
    ))?;
    if !sha256_hex(&current).eq_ignore_ascii_case(expected_written_hash) {
        return Err(format!(
            "回滚冲突：{} 已不是审计中本次直写的内容，未改动目标",
            target.display()
        ));
    }

    if meta.existed {
        write_external_mcp_target_atomic(&target, &bytes)?;
        let written = fs::read(&target)
            .ctx_fmt(format_args!("回滚后无法回读 {} 以校验", target.display()))?;
        if written != bytes {
            return Err(format!(
                "回滚后校验失败：{} 的字节与快照不一致，请手工核对",
                target.display()
            ));
        }
    } else {
        crate::commands::fs::remove_regular_file_if_unchanged(&target, &current)?;
    }

    Ok(RestoredSnapshot {
        target: target_text.to_owned(),
        existed: meta.existed,
        hash: actual,
        bytes: bytes.len(),
    })
}

/// 一次成功回滚的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredSnapshot {
    pub target: String,
    /// 快照记录里目标当时是否存在。
    pub existed: bool,
    /// 还原后的内容 hash（与快照记录的 hash 一致，否则不会返回 Ok）。
    pub hash: String,
    pub bytes: usize,
}

/// 一份快照的元信息（保留策略与列表用）。
#[derive(Debug, Clone)]
pub struct SnapshotEntry {
    pub id: String,
    pub ts_ms: u64,
}

/// 列出全部快照，按时间**降序**（最新在前）。
pub fn list_snapshots(project: &Path) -> Result<Vec<SnapshotEntry>, String> {
    let _snap_guard = rwlock_read_recover(&SNAPSHOT_PRUNE_LOCK);
    let root = canonical_project(project)?;
    let dir = anchored_state_path(&root, &snapshots_dir(&root))?;
    Ok(list_snapshot_entries_with_validity(&dir)?
        .into_iter()
        .map(|(entry, _)| entry)
        .collect())
}

#[derive(serde::Deserialize)]
struct SnapTs {
    ts_ms: Option<u64>,
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 已锚定快照目录下的单层直接子项守卫：单次 `symlink_metadata` 拒绝符号链接/重解析点与非普通文件；
/// 若并发清理导致目标消失（`ErrorKind::NotFound`）则返回 `Ok(None)` 供调用方跳过。
fn verify_direct_snapshot_child(path: &Path) -> Result<Option<fs::Metadata>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查快照元数据 {}: {e}", path.display())),
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "项目状态路径不可重定向（符号链接或重解析点）：{}",
            path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!("快照元数据不是普通文件：{}", path.display()));
    }
    Ok(Some(meta))
}

fn read_snapshot_entry_from_meta(
    id: &str,
    meta_path: &Path,
) -> Result<Option<(SnapshotEntry, bool)>, String> {
    let Some(meta) = verify_direct_snapshot_child(meta_path)? else {
        return Ok(None);
    };
    let text = match fs::read_to_string(meta_path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法读取快照元数据 {}: {e}", meta_path.display())),
    };
    let parsed_ts = serde_json::from_str::<SnapTs>(&text)
        .ok()
        .and_then(|snap| snap.ts_ms);
    let (ts_ms, meta_valid) = match parsed_ts {
        Some(ts) => (ts, true),
        None => {
            log::warn!(
                "[mcp_server::writes] snapshot meta {} missing valid ts_ms; skipping auto-prune (fail-closed)",
                meta_path.display()
            );
            (metadata_mtime_ms(&meta), false)
        }
    };
    Ok(Some((
        SnapshotEntry {
            id: id.to_string(),
            ts_ms,
        },
        meta_valid,
    )))
}

fn count_snapshot_meta_files(dir: &Path) -> Result<Option<usize>, String> {
    let read = match fs::read_dir(dir) {
        Ok(read) => read,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法读取快照目录 {}: {e}", dir.display())),
    };
    let mut count = 0usize;
    for entry in read {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("无法枚举快照目录 {}: {e}", dir.display())),
        };
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str
            .strip_suffix(".meta.json")
            .is_some_and(valid_snapshot_id)
        {
            count += 1;
        }
    }
    Ok(Some(count))
}

fn list_snapshot_entries_with_validity(dir: &Path) -> Result<Vec<(SnapshotEntry, bool)>, String> {
    let read = match fs::read_dir(dir) {
        Ok(read) => read,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("无法读取快照目录 {}: {e}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in read {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("无法枚举快照目录 {}: {e}", dir.display())),
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = name
            .strip_suffix(".meta.json")
            .filter(|id| valid_snapshot_id(id))
        else {
            continue;
        };
        let meta_path = entry.path();
        if let Some(parsed) = read_snapshot_entry_from_meta(id, &meta_path)? {
            out.push(parsed);
        }
    }
    out.sort_by(|a, b| b.0.ts_ms.cmp(&a.0.ts_ms).then(b.0.id.cmp(&a.0.id)));
    Ok(out)
}

/// 按保留策略裁剪快照，返回被删掉的 id。
///
/// 规则：最多 [`MAX_SNAPSHOTS`] 个、最多 [`MAX_AGE_SECS`] 秒，先到者为准；
/// **索引 0（最新有效快照）永不删除**，且元数据损坏的快照跳过自动裁剪（fail-closed）。
pub fn prune_snapshots(project: &Path, now_ms: u64) -> Result<Vec<String>, String> {
    let _prune_guard = rwlock_write_recover(&SNAPSHOT_PRUNE_LOCK);
    let root = canonical_project(project)?;
    let dir = anchored_state_path(&root, &snapshots_dir(&root))?;

    let within_age_sweep_window = {
        let map = lock_recover(last_age_sweep_map());
        map.get(&root).copied().is_some_and(|last| {
            now_ms >= last && now_ms.saturating_sub(last) < PRUNE_AGE_SWEEP_INTERVAL_MS
        })
    };
    if within_age_sweep_window {
        match count_snapshot_meta_files(&dir)? {
            None => return Ok(Vec::new()),
            Some(count) if count <= MAX_SNAPSHOTS => return Ok(Vec::new()),
            Some(_) => {}
        }
    }

    let entries = list_snapshot_entries_with_validity(&dir)?;
    let mut removed = Vec::new();
    let mut valid_rank = 0usize;
    for (entry, meta_valid) in entries.iter() {
        if !meta_valid {
            // 元数据损坏时不能凭 0/回退时间判断其新旧，禁止自动误删。
            continue;
        }
        let rank = valid_rank;
        valid_rank += 1;
        if rank == 0 {
            // 「不得自动删到无法回滚最近一次」——最新那份无论多旧都留着。
            continue;
        }
        let too_many = rank >= MAX_SNAPSHOTS;
        let too_old = now_ms.saturating_sub(entry.ts_ms) > MAX_AGE_SECS * 1000;
        if !too_many && !too_old {
            continue;
        }
        let meta = state_file(&root, &meta_path(&dir, &entry.id))?;
        let body = state_file(&root, &body_path(&dir, &entry.id))?;
        for path in [body, meta] {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(format!("无法裁剪快照文件 {}: {e}", path.display())),
            }
        }
        removed.push(entry.id.clone());
    }

    if !entries.is_empty() {
        let mut map = lock_recover(last_age_sweep_map());
        if map.len() > 256 {
            map.clear();
        }
        map.insert(root, now_ms);
    }

    Ok(removed)
}

/// 当前时间（unix 毫秒），保留策略的裁剪基准。
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn short_rand() -> String {
    uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(8)
        .collect()
}

#[cfg(test)]
#[path = "writes_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "writes_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "writes_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "writes_w3c5_tests.rs"]
mod w3c5_tests;
