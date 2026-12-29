// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! sync-target 决策纯支撑层——M3-3 自 `sync_target.rs` 增量剥离（S4 单轮收敛：新文件 + 原文件 re-export，外部 import 面零变化）。
//!
//! 收容：传输配置 [`SyncConfig`] 及其校验 [`validate_config`] / 无明文断言
//! [`assert_no_secret_plaintext`]、远端键守卫 [`assert_remote_key_allowed`] / 本地落点守卫
//! [`assert_local_target_allowed`]、版本与冲突裁决（[`RevisionState`] / [`PullDecision`] /
//! [`conflict_file_name`] / [`decide_pull`]）、journal 编解码与本地水位
//! （[`SyncJournalEntry`] / [`journal_line`] / [`append_journal`] / [`read_journal`] /
//! [`local_state`] / [`local_revision`]）、远端布局（[`remote_revision_dir`] /
//! [`parse_remote_revision`]）与结果 DTO（[`SyncTestResult`] / [`SyncStatus`] /
//! [`SyncPushResult`] / [`SyncPullResult`] / [`SyncConflict`]）。
//! `sync_target.rs` 经 `pub use` 回引，外部 import 面零变化
//! （外部引用留守原文件：6 个 Tauri 命令、`status_impl` / `push_impl` / `pull_impl` /
//! `conflicts_impl` 等 IO 执行层与 `WebDavTarget` 传输实现）。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::canon::archive;
use crate::err_ctx::ResultCtxExt;

use super::sync_target::{
    conflict_file_name, journal_line, SYNC_ITEM_JOURNAL_FILE, SYNC_JOURNAL_FILE,
};

// M9：配置校验/结果 DTO 与逐项裁决执行分别剥离至 sync_target_decision_config / sync_target_decision_apply。
pub use super::sync_target_decision_apply::{
    apply_item_decisions_impl, SyncItemDecisionRequest, SyncItemDecisionResult,
};
#[cfg(test)]
use super::sync_target_decision_apply::{assert_safe_relative_path, sanitize_batch_token};
pub use super::sync_target_decision_config::{
    assert_local_target_allowed, assert_no_secret_plaintext, assert_remote_key_allowed,
    parse_remote_revision, remote_revision_dir, validate_config, SyncConfig, SyncConflict,
    SyncPullResult, SyncPushResult, SyncStatus, SyncTestResult,
};
pub(crate) use super::sync_target_decision_config::{
    redact_sync_url, validate_relative_posix_prefix,
};

// ── 版本与冲突 ─────────────────────────────────────────────────────────────

/// 单调版本 + 内容指纹（判新旧只认这两项；时间戳仅作显示）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionState {
    pub revision: u64,
    pub content_hash: String,
}

/// 拉取裁决。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PullDecision {
    /// 远端为同一状态（幂等）或更新 → 入库为新快照。
    Apply,
    /// 远端更旧 → 拒绝覆盖本地新态（**防旧快照回退**）。
    RefuseStale { local: u64, remote: u64 },
    /// 同版本号但内容不一致 → 保留冲突副本（终止态，不是失败）。
    KeepBoth { conflict_name: String },
}

/// 拉取裁决（纯函数）。
///
/// - 远端更旧 → `RefuseStale`（**绝不静默覆盖**本地新态）。
/// - 同版本号且指纹相同 → `Apply`（幂等无操作）。
/// - 同版本号但指纹不同 → `KeepBoth`（真分歧，保留双方）。
/// - 远端更新 → `Apply`（仍以快照入库，不做文件树替换）。
///
/// `KeepBoth` 的逐项展开见 [`decide_pull_items`]（G2b）：只有该终止态需要「逐项选哪侧」。
pub fn decide_pull(
    local: &RevisionState,
    remote: &RevisionState,
    device_id: &str,
    timestamp: &str,
) -> Result<PullDecision, String> {
    if remote.revision < local.revision {
        return Ok(PullDecision::RefuseStale {
            local: local.revision,
            remote: remote.revision,
        });
    }
    if remote.revision == local.revision && remote.content_hash != local.content_hash {
        return Ok(PullDecision::KeepBoth {
            conflict_name: conflict_file_name(device_id, timestamp)?,
        });
    }
    Ok(PullDecision::Apply)
}

/// [`decide_pull`] 的 `KeepBoth` 终止态**逐项展开**（G2b）。
///
/// 只有 `KeepBoth` 需要逐项裁决：`Apply` 是幂等入库、`RefuseStale` 是拒绝覆盖，
/// 两者都没有「选哪一侧」的问题 → 一律返回空清单（不做多余计算，也不给 UI 递假选项）。
pub fn decide_pull_items(
    decision: &PullDecision,
    has_base: bool,
    base_dir: Option<&Path>,
    mine_dir: Option<&Path>,
    theirs_dir: Option<&Path>,
) -> Result<Vec<SyncDiffItem>, String> {
    if !matches!(decision, PullDecision::KeepBoth { .. }) {
        return Ok(Vec::new());
    }
    diff_trees(has_base, base_dir, mine_dir, theirs_dir)
}

// ── journal ────────────────────────────────────────────────────────────────

/// journal 条目：`(manifest_id, revision, device_id, direction, ts)` + 内容指纹。
///
/// `content_hash` 是本实现对卡片元组的**扩展**：没有它就无从判定「同版本异内容」
/// 这一真分歧分支，冲突裁决只能靠猜。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncJournalEntry {
    pub manifest_id: String,
    pub revision: u64,
    pub device_id: String,
    /// `push` | `pull` | `conflict` | `refused`。
    ///
    /// `conflict` = 同版本异内容的 KeepBoth 终止态；`refused` = 远端更旧、本地新态被保留
    /// （RefuseStale，**不是** keep_both：从未做过三路展开，也不存在冲突副本目录）。
    pub direction: String,
    pub ts: String,
    #[serde(default)]
    pub content_hash: String,
    /// G2b 基线指针：本批次所基于的版本号。
    ///
    /// **老 manifest 缺此字段 → `None` = 无 base**：既不迁移也不重写历史批次，
    /// 无 base 的批次在逐项裁决里只能「保留两者」（见 [`diff_item`]）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_rev: Option<u64>,
    /// G2b 基线指针：本批次所基于的内容指纹（与 `base_rev` 成对；缺一即视为无 base）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_content_hash: Option<String>,
}

fn journal_path(project_path: &Path) -> PathBuf {
    project_path.join(SYNC_JOURNAL_FILE)
}

/// 追加一条 journal 记录（#137.2: 持 `FILE_MUTATION_LOCK` + 标记 `mark_app_write_path`）。
pub fn append_journal(project_path: &Path, entry: &SyncJournalEntry) -> Result<(), String> {
    let path = journal_path(project_path);
    let line = journal_line(entry)?;
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ctx("[sync_target] create journal dir failed")?;
    }
    crate::commands::file_sync_store::mark_app_write_path(&path);
    let mut sink = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ctx("[sync_target] open journal failed")?;
    use std::io::Write;
    writeln!(sink, "{line}").ctx("[sync_target] append journal failed")
}

/// 严格读取 journal（仅在文件不存在时返回空；#137.2: 对崩溃截断的无换行尾行做告警隔离而非砖化全部同步命令，
/// 仍对中间坏行或全文件损坏 fail-closed 防止水位归 0）。
pub fn try_read_journal(project_path: &Path) -> Result<Vec<SyncJournalEntry>, String> {
    let path = journal_path(project_path);
    let raw = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("[sync_target] read journal failed: {e}")),
    };
    let ends_with_newline = raw.ends_with('\n');
    let lines: Vec<&str> = raw.lines().collect();
    let last_idx = lines.len().saturating_sub(1);
    let mut entries = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<SyncJournalEntry>(line) {
            Ok(parsed) => entries.push(parsed),
            Err(err) => {
                // 仅在已有合法记录且末行缺少换行符（典型写半行崩溃截断）时跳过并隔离该截断尾行。
                if idx == last_idx && !ends_with_newline && !entries.is_empty() {
                    log::warn!(
                        "[sync_target] ignoring crash-truncated trailing journal line {} in '{}': {err}",
                        idx + 1,
                        path.display()
                    );
                    quarantine_truncated_journal_tail(&path, &lines[..last_idx], line);
                    break;
                }
                return Err(format!(
                    "[sync_target] corrupt journal line {} in '{}': {err}",
                    idx + 1,
                    path.display()
                ));
            }
        }
    }
    Ok(entries)
}

fn quarantine_truncated_journal_tail(path: &Path, valid_lines: &[&str], bad_tail: &str) {
    let Ok(_mutation) = crate::commands::fs::lock_file_mutations() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let quarantine_path = parent.join("sync-journal.truncated.log");
        if let Ok(mut q) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&quarantine_path)
        {
            use std::io::Write;
            let _ = writeln!(q, "{bad_tail}");
        }
    }
    let mut repaired = valid_lines.join("\n");
    if !repaired.is_empty() {
        repaired.push('\n');
    }
    crate::commands::file_sync_store::mark_app_write_path(path);
    let _ = crate::commands::fs::write_atomic_physical_bytes(path, repaired.as_bytes());
}

/// 读取 journal（兼容既有只读/测试调用；生产同步裁决请使用 [`try_read_journal`]）。
#[cfg(test)]
pub fn read_journal(project_path: &Path) -> Vec<SyncJournalEntry> {
    let Ok(raw) = fs::read_to_string(journal_path(project_path)) else {
        return Vec::new();
    };
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<SyncJournalEntry>(line).ok())
        .collect()
}

/// 该方向的 journal 行是否携带「已应用的版本态」。
///
/// `conflict`（KeepBoth）与 `refused`（RefuseStale）都是**未应用**的终止态：
/// 它们记录的 revision / content_hash 是远端值，不是本地已达成的状态，
/// 因此绝不能进 `local_state` 水位，也不能当 `base_state_before` 的基线候选。
fn direction_carries_state(direction: &str) -> bool {
    direction != "conflict" && direction != "refused"
}

fn local_state_from_entries(entries: Vec<SyncJournalEntry>, manifest_id: &str) -> RevisionState {
    entries
        .into_iter()
        .filter(|entry| {
            entry.manifest_id == manifest_id && direction_carries_state(&entry.direction)
        })
        .max_by_key(|entry| entry.revision)
        .map(|entry| RevisionState {
            revision: entry.revision,
            content_hash: entry.content_hash,
        })
        .unwrap_or(RevisionState {
            revision: 0,
            content_hash: String::new(),
        })
}

/// 严格读取本地已知状态（journal 读取或解析失败直接报错，禁止静默归零）。
pub fn try_local_state(project_path: &Path, manifest_id: &str) -> Result<RevisionState, String> {
    Ok(local_state_from_entries(
        try_read_journal(project_path)?,
        manifest_id,
    ))
}

/// 本地已知状态：该 `manifest_id` 在 journal 中 revision 最大的那条记录。
#[cfg(test)]
pub fn local_state(project_path: &Path, manifest_id: &str) -> RevisionState {
    local_state_from_entries(read_journal(project_path), manifest_id)
}

/// 严格读取指定版本**之前**的最近一次同步态（journal 异常时直接报错）。
pub fn try_base_state_before(
    project_path: &Path,
    manifest_id: &str,
    revision: u64,
) -> Result<Option<RevisionState>, String> {
    Ok(try_read_journal(project_path)?
        .into_iter()
        .filter(|entry| {
            entry.manifest_id == manifest_id
                && direction_carries_state(&entry.direction)
                && entry.revision < revision
                && !entry.content_hash.is_empty()
        })
        .max_by_key(|entry| entry.revision)
        .map(|entry| RevisionState {
            revision: entry.revision,
            content_hash: entry.content_hash,
        }))
}

// ── 逐项裁决（G2b）：base 指针 / 三路 diff / 逐项 journal / 批次明细 ────────────
//
// 语义边界（改动前先读）：
//   - **默认裁决恒为 `keep_both`**：本节的任何解析失败、无 base、缺侧、路径不可信
//     都回落到「保留两者」，绝不因为代码路径而升级成覆盖。
//   - **逐项选择必须显式**：`PickMine` / `PickTheirs` 只能由 [`apply_item_decisions_impl`]
//     在带 `actor`（显式用户动作来源）的调用里落地；没有 actor 一律拒绝。
//   - **落盘不碰工作文件树**：裁决结果写到 `.novel/resolutions/<batch>/<path>`，
//     与 `.novel/.conflict-*` 同属过程面；远端副本永非真值（INV-3）。
//   - **单项失败不滚整体**：每项独立落盘 + 独立记账，失败项标 `error` 可重试。

/// 逐项裁决取值：采用本地侧。
pub const PICK_MINE: &str = "pick_mine";
/// 逐项裁决取值：采用远端侧。
pub const PICK_THEIRS: &str = "pick_theirs";
/// 逐项裁决取值：保留两者（**恒为兜底**）。
pub const PICK_KEEP_BOTH: &str = "keep_both";

/// 逐项状态码：已按裁决落盘。
pub const ITEM_STATUS_APPLIED: &str = "applied";
/// 逐项状态码：保留两者（无落盘动作）。
pub const ITEM_STATUS_KEEP_BOTH: &str = "keep_both";
/// 逐项状态码：被拒绝（远端更旧等终止态）。
pub const ITEM_STATUS_REFUSED: &str = "refused";
/// 逐项状态码：失败（可重试；不影响同批其他项）。
pub const ITEM_STATUS_ERROR: &str = "error";

/// 三路状态码：三侧一致。
pub const DIFF_UNCHANGED: &str = "unchanged";
/// 三路状态码：仅本地侧变化。
pub const DIFF_MINE_ONLY: &str = "mine_only";
/// 三路状态码：仅远端侧变化。
pub const DIFF_THEIRS_ONLY: &str = "theirs_only";
/// 三路状态码：两侧都变但内容一致（伪冲突）。
pub const DIFF_BOTH_SAME: &str = "both_same";
/// 三路状态码：**双改**（两侧都变且互不相同）→ 唯一可逐项选择的形态。
pub const DIFF_BOTH_CHANGED: &str = "both_changed";
/// 三路状态码：无 base 指针（或三侧不齐）→ 逐项只能保留两者。
pub const DIFF_NO_BASE: &str = "no_base";

/// 逐项裁决取值（强类型面；wire 仍用上面的稳定字面量）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickChoice {
    /// 采用本地侧。
    PickMine,
    /// 采用远端侧。
    PickTheirs,
    /// 保留两者（兜底）。
    KeepBoth,
}

impl PickChoice {
    /// 稳定字面量（journal 与 IPC 同值）。
    pub fn as_str(self) -> &'static str {
        match self {
            PickChoice::PickMine => PICK_MINE,
            PickChoice::PickTheirs => PICK_THEIRS,
            PickChoice::KeepBoth => PICK_KEEP_BOTH,
        }
    }

    /// 严格解析：只接受三个稳定字面量，其余一律报错（命令入口用）。
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            PICK_MINE => Ok(PickChoice::PickMine),
            PICK_THEIRS => Ok(PickChoice::PickTheirs),
            PICK_KEEP_BOTH => Ok(PickChoice::KeepBoth),
            other => Err(format!(
                "[sync_target] unknown per-item decision '{other}' (expected pick_mine / pick_theirs / keep_both)"
            )),
        }
    }

    /// 宽松解析：未知值**回落 keep_both**（读历史 journal 用；fail-closed，绝不升级为覆盖）。
    pub fn parse_lenient(raw: &str) -> Self {
        Self::parse_strict(raw).unwrap_or(PickChoice::KeepBoth)
    }

    /// 无 base 时是否允许：只有 `keep_both` 允许（无 base 禁覆盖，缓解 R2）。
    pub fn allowed_without_base(self) -> bool {
        matches!(self, PickChoice::KeepBoth)
    }
}

/// 三路 diff 的单项（纯数据；不含内容本体，只含指纹与长度）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncDiffItem {
    /// 相对路径（POSIX 分隔符）。
    pub path: String,
    /// 见 `DIFF_*` 常量。
    pub status: String,
    /// 是否可逐项选择（仅「双改 + 三侧齐全」为 true）。
    pub pickable: bool,
    /// 是否存在可用的 base 内容（无 → 逐项只能保留两者）。
    pub base_available: bool,
    /// 允许的裁决值（无 base / 不可选 → 仅 `keep_both`）。
    pub choices: Vec<String>,
    /// 默认裁决：**恒为 keep_both**。
    pub default_decision: String,
    pub base_hash: Option<String>,
    pub mine_hash: Option<String>,
    pub theirs_hash: Option<String>,
    pub base_bytes: Option<u64>,
    pub mine_bytes: Option<u64>,
    pub theirs_bytes: Option<u64>,
}

/// 单文件三路分类（纯函数）。
///
/// `has_base` 是**可用性**判定（有 base 指针 **且** base 内容可取），不是「该文件在 base 里存在」：
/// 文件在 base 里不存在（新增）仍是合法三路形态，只要 base 树本身在。
pub fn diff_item(
    path: &str,
    has_base: bool,
    base: Option<&[u8]>,
    mine: Option<&[u8]>,
    theirs: Option<&[u8]>,
) -> SyncDiffItem {
    let base_hash = base.map(archive::block_hash);
    let mine_hash = mine.map(archive::block_hash);
    let theirs_hash = theirs.map(archive::block_hash);
    let mine_changed = mine_hash != base_hash;
    let theirs_changed = theirs_hash != base_hash;
    let (status, pickable) = if !has_base {
        (DIFF_NO_BASE, false)
    } else if !mine_changed && !theirs_changed {
        (DIFF_UNCHANGED, false)
    } else if mine_changed && !theirs_changed {
        (DIFF_MINE_ONLY, false)
    } else if !mine_changed && theirs_changed {
        (DIFF_THEIRS_ONLY, false)
    } else if mine_hash == theirs_hash {
        (DIFF_BOTH_SAME, false)
    } else {
        (DIFF_BOTH_CHANGED, true)
    };
    SyncDiffItem {
        path: path.to_string(),
        status: status.to_string(),
        pickable,
        base_available: has_base,
        choices: if pickable {
            vec![
                PICK_MINE.to_string(),
                PICK_THEIRS.to_string(),
                PICK_KEEP_BOTH.to_string(),
            ]
        } else {
            vec![PICK_KEEP_BOTH.to_string()]
        },
        default_decision: PICK_KEEP_BOTH.to_string(),
        base_hash,
        mine_hash,
        theirs_hash,
        base_bytes: base.map(|bytes| bytes.len() as u64),
        mine_bytes: mine.map(|bytes| bytes.len() as u64),
        theirs_bytes: theirs.map(|bytes| bytes.len() as u64),
    }
}

/// 枚举 `root` 下的相对文件路径（跳过隐藏组件，与归档枚举同口径）。
fn collect_relative_files(root: &Path, out: &mut BTreeSet<String>) -> Result<(), String> {
    if !root.is_dir() {
        return Ok(());
    }
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(64)
    {
        let entry = entry.ctx_fmt(format_args!("[sync_target] walk {} failed", root.display()))?;
        if entry.path_is_symlink() || !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .ctx("[sync_target] strip_prefix failed")?
            .to_string_lossy()
            .replace('\\', "/");
        if relative.split('/').any(|part| part.starts_with('.')) {
            continue;
        }
        out.insert(relative);
    }
    Ok(())
}

fn read_optional(root: Option<&Path>, relative: &str) -> Result<Option<Vec<u8>>, String> {
    let Some(root) = root else {
        return Ok(None);
    };
    match fs::read(root.join(relative)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "[sync_target] read diff file '{relative}' failed: {e}"
        )),
    }
}

/// 三路目录 diff（纯读；不写任何东西）。
///
/// - `has_base`：本批次是否有 base 指针（journal `base_rev` + `base_content_hash` 成对）。
/// - 任一侧目录缺失 → 该侧视为「不可知」：清单仍生成，但**一律不可逐项选择**
///   （缺侧时「变化」判定不可信，任何自动选择都可能变成隐式覆盖）。
pub fn diff_trees(
    has_base: bool,
    base_dir: Option<&Path>,
    mine_dir: Option<&Path>,
    theirs_dir: Option<&Path>,
) -> Result<Vec<SyncDiffItem>, String> {
    let base_root = if has_base {
        base_dir.filter(|path| path.is_dir())
    } else {
        None
    };
    let mine_root = mine_dir.filter(|path| path.is_dir());
    let theirs_root = theirs_dir.filter(|path| path.is_dir());
    if mine_root.is_none() && theirs_root.is_none() {
        return Ok(Vec::new());
    }
    let mut paths: BTreeSet<String> = BTreeSet::new();
    for root in [base_root, mine_root, theirs_root].into_iter().flatten() {
        collect_relative_files(root, &mut paths)?;
    }
    let sides_known = mine_root.is_some() && theirs_root.is_some();
    let mut items: Vec<SyncDiffItem> = Vec::with_capacity(paths.len());
    for path in paths {
        let base = read_optional(base_root, &path)?;
        let mine = read_optional(mine_root, &path)?;
        let theirs = read_optional(theirs_root, &path)?;
        let mut item = diff_item(
            &path,
            base_root.is_some(),
            base.as_deref(),
            mine.as_deref(),
            theirs.as_deref(),
        );
        if !sides_known {
            if item.status == DIFF_BOTH_CHANGED {
                item.status = DIFF_NO_BASE.to_string();
            }
            item.pickable = false;
            item.choices = vec![PICK_KEEP_BOTH.to_string()];
        }
        items.push(item);
    }
    Ok(items)
}

// ── 逐项 journal（与传输 journal 分文件） ───────────────────────────────────

/// 逐项 journal 记录（JSONL）。
///
/// 为什么不写进 [`SYNC_JOURNAL_FILE`]：`local_state` / `local_revision` 以该文件的
/// **单调版本水位**为准，混入逐项行会污染水位（判新旧只能靠传输记录）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncItemRecord {
    /// 批次键：`<manifest_id>@<ts>@<direction>`（与传输 journal 行一一对应）。
    ///
    /// 方向入键是硬要求：同一 ts 下 push 与 pull 是两条不同批次（见 [`batch_id_of`]）。
    /// 历史记录可能仍是无方向旧键（`<manifest_id>@<ts>`），读取侧靠 `direction` 兜底匹配。
    pub batch_id: String,
    pub manifest_id: String,
    pub revision: u64,
    /// `push` | `pull` | `conflict`。
    pub direction: String,
    pub ts: String,
    pub device_id: String,
    /// 相对路径（POSIX；push 为产物文件名，pull 为 `manifest.json` / `blocks/<hash>`）。
    pub path: String,
    /// 见 `ITEM_STATUS_*` / `DIFF_*` 常量。
    pub status: String,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 逐项裁决（`pick_mine` / `pick_theirs` / `keep_both`；未裁决 → None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    /// 显式用户动作来源（无 actor 不允许 `pick_*`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    /// 裁决时间（RFC 3339 / ISO 8601）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
}

/// 批次键（传输 journal 行与逐项记录共用同一键）。
///
/// **方向必须入键**：`run_cycle` 在同一 timestamp 下先 push 后 pull，若键只由
/// `(manifest_id, ts)` 组成，push 与 pull 两行会撞成同一个键：
///   1. 前端按 `batch.batch_id` 做 key 会撞键（React 复用/错位节点）；
///   2. `items_from_records` 按 batch_id 过滤 → 两条批次各自显示 push+pull 并集项；
///   3. `apply_item_decisions_impl` 的 `.rev().find(...)` 永远命中后写的那条
///      （push 批次的 base 语义被静默替换）。
///
/// 所以键形为 `<manifest_id>@<ts>@<direction>`。
pub fn batch_id_of(manifest_id: &str, ts: &str, direction: &str) -> String {
    format!("{manifest_id}@{ts}@{direction}")
}

/// 旧版批次键（无方向后缀）：**只用于读历史 journal**，新写入一律用 [`batch_id_of`]。
///
/// 历史数据里 push / pull 两行本来就共用这个键，这个歧义无法事后拆开；
/// 保留它的唯一目的是让老逐项记录仍然能挂回自己的批次（不迁移、不重写历史）。
fn legacy_batch_id(manifest_id: &str, ts: &str) -> String {
    format!("{manifest_id}@{ts}")
}

/// 逐项记录是否属于某个（已带方向的）批次：兼容旧无方向键的历史记录。
///
/// 旧记录的键里没有方向，但它自己的 `direction` 字段有——所以老记录只在
/// 「方向也相同」时才算匹配，避免同 ts 的 push / pull 两条批次都抢同一批老记录。
fn record_belongs_to_batch(
    record: &SyncItemRecord,
    manifest_id: &str,
    ts: &str,
    direction: &str,
) -> bool {
    record.batch_id == batch_id_of(manifest_id, ts, direction)
        || (record.batch_id == legacy_batch_id(manifest_id, ts) && record.direction == direction)
}

fn item_journal_path(project_path: &Path) -> PathBuf {
    project_path.join(SYNC_ITEM_JOURNAL_FILE)
}

/// 追加一条逐项记录（#137.2: 持 `FILE_MUTATION_LOCK` + 标记 `mark_app_write_path`）。
pub fn append_item_journal(project_path: &Path, record: &SyncItemRecord) -> Result<(), String> {
    let path = item_journal_path(project_path);
    let line = serde_json::to_string(record).ctx("[sync_target] item journal encode failed")?;
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ctx("[sync_target] create item journal dir failed")?;
    }
    crate::commands::file_sync_store::mark_app_write_path(&path);
    let mut sink = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ctx("[sync_target] open item journal failed")?;
    use std::io::Write;
    writeln!(sink, "{line}").ctx("[sync_target] append item journal failed")
}

/// 严格读取逐项记录（仅在文件不存在时返回空；I/O 失败或坏行直接报错）。
pub fn try_read_item_journal(project_path: &Path) -> Result<Vec<SyncItemRecord>, String> {
    let path = item_journal_path(project_path);
    let raw = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("[sync_target] read item journal failed: {e}")),
    };
    let mut records = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parsed = serde_json::from_str::<SyncItemRecord>(line).ctx_fmt(format_args!(
            "[sync_target] corrupt item journal line {} in '{}'",
            idx + 1,
            path.display()
        ))?;
        records.push(parsed);
    }
    Ok(records)
}

/// 读取逐项记录（兼容既有只读/测试调用；生产查询请使用 [`try_read_item_journal`]）。
#[cfg(test)]
pub fn read_item_journal(project_path: &Path) -> Vec<SyncItemRecord> {
    let Ok(raw) = fs::read_to_string(item_journal_path(project_path)) else {
        return Vec::new();
    };
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<SyncItemRecord>(line).ok())
        .collect()
}

// ── 批次明细 DTO ────────────────────────────────────────────────────────────

/// 批次里的单项（文件 / 内容块）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncBatchItem {
    pub path: String,
    /// `push` | `pull` | `conflict` | `refused`（与所属批次方向一致）。
    pub direction: String,
    pub status: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    /// 是否可逐项三选一（无 base / 缺侧恒 false）。
    pub pickable: bool,
    pub base_available: bool,
    pub choices: Vec<String>,
    pub default_decision: String,
}

/// 批次明细：一条传输 journal 记录 + 其逐项记录 + （冲突批次的）三路 diff。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncBatch {
    pub batch_id: String,
    pub manifest_id: String,
    pub revision: u64,
    pub direction: String,
    pub device_id: String,
    pub ts: String,
    pub content_hash: String,
    /// G2b 基线指针（老批次 → None = 无 base，不迁移）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_rev: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_content_hash: Option<String>,
    /// base 指针是否成对存在。
    pub base_available: bool,
    /// `applied` | `keep_both` | `refused` | `resolved` | `partial`。
    pub status: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mine_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theirs_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_root: Option<String>,
    pub items: Vec<SyncBatchItem>,
}

/// 传输健康行的 `manifest_id`（不是批次，不进批次明细）。
const TRANSPORT_HEALTH_MANIFEST: &str = "transport-health";

/// 本地快照目录（`remote-<id>-rev-<n>`；不存在 → None）。
pub(super) fn snapshot_dir(
    project_path: &Path,
    manifest_id: &str,
    revision: u64,
) -> Option<PathBuf> {
    let dir = project_path
        .join(".novel/snapshots")
        .join(format!("remote-{manifest_id}-rev-{revision}"));
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// 批次三侧根目录（**从 journal + 落盘布局推导**，不额外持久化）。
struct BatchRoots {
    mine: Option<PathBuf>,
    theirs: Option<PathBuf>,
    base: Option<PathBuf>,
}

fn batch_roots(project_path: &Path, entry: &SyncJournalEntry) -> BatchRoots {
    let mine = snapshot_dir(project_path, &entry.manifest_id, entry.revision);
    let base = entry
        .base_rev
        .and_then(|revision| snapshot_dir(project_path, &entry.manifest_id, revision));
    // 冲突批次的远端侧 = 冲突副本目录（命名由 (device, ts) 唯一确定）。
    // RefuseStale（`refused`）从不创建冲突副本 → theirs 恒为 None（不假装有三路明细）。
    let theirs = if entry.direction == "conflict" {
        conflict_file_name(&entry.device_id, &entry.ts)
            .ok()
            .map(|name| project_path.join(".novel").join(name))
            .filter(|path| path.is_dir())
    } else {
        None
    };
    BatchRoots { mine, theirs, base }
}

/// base 是否**真的**可用：指针成对 **且** base 快照目录存在。
///
/// 为什么不能只看指针：纯 push 工作流从不生成 base 快照；`.novel/snapshots/` 也可能
/// 被清理。展示侧（`diff_trees`）用 `base_dir.filter(is_dir)` 判定可用性，逐项裁决
/// 的写入门禁必须用**同一个判据**——否则会出现「UI 显示不可选，直接 IPC 却写得进去」
/// 的两套标准（R2 的「无 base 时 mine/theirs 真被拒」只在指针缺失时成立）。
pub(super) fn base_available_for(project_path: &Path, entry: &SyncJournalEntry) -> bool {
    let Some(base_rev) = entry.base_rev else {
        return false;
    };
    if entry.base_content_hash.is_none() {
        return false;
    }
    snapshot_dir(project_path, &entry.manifest_id, base_rev).is_some()
}

fn display_relative(project_path: &Path, path: &Option<PathBuf>) -> Option<String> {
    let path = path.as_ref()?;
    let relative = path.strip_prefix(project_path).unwrap_or(path.as_path());
    Some(relative.to_string_lossy().replace('\\', "/"))
}

fn batch_status(entry: &SyncJournalEntry, items: &[SyncBatchItem]) -> String {
    if items.iter().any(|item| item.status == ITEM_STATUS_ERROR) {
        return "partial".to_string();
    }
    if items.iter().any(|item| {
        item.decision.as_deref() == Some(PICK_MINE) || item.decision.as_deref() == Some(PICK_THEIRS)
    }) {
        return "resolved".to_string();
    }
    // RefuseStale **必须先于** conflict 判：它写的是「远端更新被拒」，不是
    // 「用户选择保留两边」。旧实现把两者都写成 direction=conflict，于是 refused
    // 永远不可达（DTO 声明的 status 值域里的 refused 成了死值）。
    if entry.direction == "refused" {
        return ITEM_STATUS_REFUSED.to_string();
    }
    if entry.direction == "conflict" {
        return ITEM_STATUS_KEEP_BOTH.to_string();
    }
    if entry.direction == "push" || entry.direction == "pull" {
        return ITEM_STATUS_APPLIED.to_string();
    }
    entry.direction.clone()
}

/// 逐项记录 → 批次单项（同一路径取**最后一条**：后来的裁决覆盖先前的传输态）。
fn items_from_records(records: &[SyncItemRecord], base_available: bool) -> Vec<SyncBatchItem> {
    let mut latest: Vec<&SyncItemRecord> = Vec::new();
    for record in records {
        if let Some(existing) = latest.iter_mut().find(|item| item.path == record.path) {
            *existing = record;
        } else {
            latest.push(record);
        }
    }
    latest
        .into_iter()
        .map(|record| SyncBatchItem {
            path: record.path.clone(),
            direction: record.direction.clone(),
            status: record.status.clone(),
            duration_ms: record.duration_ms,
            error: record.error.clone(),
            // 历史 journal 里的未知取值一律归一到 keep_both（fail-closed，绝不升级为覆盖）。
            decision: record
                .decision
                .as_deref()
                .map(|raw| PickChoice::parse_lenient(raw).as_str().to_string()),
            actor: record.actor.clone(),
            decided_at: record.decided_at.clone(),
            pickable: false,
            base_available,
            choices: vec![PICK_KEEP_BOTH.to_string()],
            default_decision: PICK_KEEP_BOTH.to_string(),
        })
        .collect()
}

/// 把三路 diff 合进批次单项（同路径：diff 决定「是否可逐项选择」）。
fn merge_diff_items(items: &mut Vec<SyncBatchItem>, diff: Vec<SyncDiffItem>) {
    for entry in diff {
        if let Some(existing) = items.iter_mut().find(|item| item.path == entry.path) {
            existing.pickable = entry.pickable;
            existing.base_available = entry.base_available;
            existing.choices = entry.choices.clone();
            existing.default_decision = entry.default_decision.clone();
            if entry.pickable {
                existing.status = DIFF_BOTH_CHANGED.to_string();
            }
        } else {
            items.push(SyncBatchItem {
                path: entry.path,
                direction: "pull".to_string(),
                status: entry.status,
                duration_ms: 0,
                error: None,
                decision: None,
                actor: None,
                decided_at: None,
                pickable: entry.pickable,
                base_available: entry.base_available,
                choices: entry.choices,
                default_decision: entry.default_decision,
            });
        }
    }
    items.sort_by(|a, b| a.path.cmp(&b.path));
}

/// 批次明细（最近 `limit` 批，时间升序返回）。
pub fn batches_impl(project_path: &Path, limit: usize) -> Result<Vec<SyncBatch>, String> {
    let entries = try_read_journal(project_path)?;
    let records = try_read_item_journal(project_path)?;
    let mut batches: Vec<SyncBatch> = Vec::new();
    for entry in entries.iter().rev() {
        if batches.len() >= limit {
            break;
        }
        if entry.manifest_id == TRANSPORT_HEALTH_MANIFEST {
            continue;
        }
        let batch_id = batch_id_of(&entry.manifest_id, &entry.ts, &entry.direction);
        // 展示判据与写入门禁同源：指针成对 **且** base 快照目录存在。
        let base_available = base_available_for(project_path, entry);
        let batch_records: Vec<SyncItemRecord> = records
            .iter()
            .filter(|record| {
                record_belongs_to_batch(record, &entry.manifest_id, &entry.ts, &entry.direction)
            })
            .cloned()
            .collect();
        let mut items = items_from_records(&batch_records, base_available);
        let roots = batch_roots(project_path, entry);
        if entry.direction == "conflict" {
            // 只有真正的 KeepBoth 冲突批次才做三路展开。`refused` 从不创建
            // `.conflict-<device>-<ts>` 副本（theirs_root 恒为 None），展开出来的
            // 三路明细本身不成立 → 一律不展开。
            let decision = PullDecision::KeepBoth {
                conflict_name: conflict_file_name(&entry.device_id, &entry.ts).unwrap_or_default(),
            };
            let diff = decide_pull_items(
                &decision,
                base_available,
                roots.base.as_deref(),
                roots.mine.as_deref(),
                roots.theirs.as_deref(),
            )?;
            merge_diff_items(&mut items, diff);
        }
        let duration_ms = items.iter().map(|item| item.duration_ms).sum();
        batches.push(SyncBatch {
            batch_id,
            manifest_id: entry.manifest_id.clone(),
            revision: entry.revision,
            direction: entry.direction.clone(),
            device_id: entry.device_id.clone(),
            ts: entry.ts.clone(),
            content_hash: entry.content_hash.clone(),
            base_rev: entry.base_rev,
            base_content_hash: entry.base_content_hash.clone(),
            base_available,
            status: batch_status(entry, &items),
            duration_ms,
            error: items.iter().find_map(|item| item.error.clone()),
            mine_root: display_relative(project_path, &roots.mine),
            theirs_root: display_relative(project_path, &roots.theirs),
            base_root: display_relative(project_path, &roots.base),
            items,
        });
    }
    batches.reverse();
    Ok(batches)
}

#[cfg(test)]
#[path = "sync_target_decision_tests.rs"]
mod g2b_tests;

#[cfg(test)]
#[path = "sync_target_decision_w3c5_tests.rs"]
mod w3c5_tests;
