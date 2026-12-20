// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-004 云端备份（WebDAV 传输目标适配器 + 推送 / 拉取 / 冲突保留）。
//!
//! ## 定位（为什么不是第二个传输引擎）
//! 本能力是既有备份链的**传输目标适配器**，不是新能力（data-architect 结论）：
//! 推送对象只能是既有导出产物，拉取结果是**快照入库**，绝不做工作文件树替换。
//! 既有那条持续性文件监听通道是另一条语义（它把传输状态渗进运行时真源），
//! 本模块**刻意不与其共享任何抽象**：合并二者会污染 `.novel/status.json`（违反 C-001）。
//! 模块内因此不出现该通道的任何标识符（见 `does_not_merge_live_sync_engine` 自检）。
//!
//! ## 真值边界（INV-3）
//! - **远端任一副本皆非真值**：远端只是传输镜像；版本水位留在本地过程库。
//! - 远端对象键不得镜像本地真值面（[`assert_remote_key_allowed`]）。
//! - 本地落点一律经 TASK-002 的写入权威判定，且**只接受 `Allow`**
//!   （[`assert_local_target_allowed`]）——严于矩阵：`QM/`、`canon` 在矩阵里只是
//!   `RequireGate`，但一份远端副本连「过门」的资格都没有。
//! - 拉取是**显式确认**的恢复动作，且表现为**快照入库**（`.novel/snapshots/`）。
//!
//! ## 冲突语义
//! `conflict` 是**终止态而非失败**：远端较旧时拒绝覆盖本地新态（防旧快照回退），
//! 确有不一致（同版本号、异内容指纹）时保留 `.conflict-<device>-<timestamp>` 副本，
//! **MUST NOT 静默覆盖**。本地侧因「从不被覆盖」而天然保留 → 默认裁决即「保留两者」。
//!
//! ## 凭据
//! 配置只存 `credential_ref`（`nb:<domain>:<account>`），密钥本体惰性取自 OS keyring
//! （TASK-003）。凭据不可用时调用方 MUST 关闭该传输目标，**禁止**明文回退。
//!
//! ## G1：第二种传输实现（GitHub 私有仓）
//! [`GitHubTarget`] 与 [`WebDavTarget`] 并列，**只**实现同一 [`SyncTarget`] 三原语，
//! 因此推送 / 拉取 / 冲突裁决全部复用既有执行层——GitHub 不是第二套同步引擎。
//! 传输选型由 [`choose_transfer_path`]（R1，阈值 [`CONTENTS_API_MAX_BYTES`]）决定：
//! 小对象走 contents API 单 PUT（带 sha 并发保护），大对象（含备份 zip）走 Git Data API。
//! 凭据域固定为 `nb:github:<account>`（[`validate_github_config`] 在配置期硬拒其他域）。
//!
//! ## G2a：第三种传输实现（本地文件夹）
//! [`LocalFolderTarget`] 与上两者并列，同样只实现 [`SyncTarget`] 三原语；写入通道沿用
//! `commands::fs` 的直读写语义（`std::fs`，不经 HTTP、不经凭据库）。因此本地目标
//! **不需要** `credential_ref`（配置期要求其为空串），凭据链在 UI 上整段隐藏。
//! 传输选型由 `endpoint` 字面量决定：[`LOCAL_ENDPOINT`] / [`GITHUB_ENDPOINT`] / 其余按
//! WebDAV URL；三者在 [`build_target`] 里收敛成同一 [`ConfiguredTarget`]，于是推送 /
//! 拉取 / 冲突裁决 / journal 全部复用既有编排（没有第二套同步引擎）。

use std::fs;
use std::path::{Path, PathBuf};

#[cfg(test)]
use std::collections::BTreeMap;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(test)]
use std::sync::Arc;
#[cfg(test)]
use std::time::Duration;

use crate::canon::archive;
use crate::commands::secret_store::{is_available_sync, store_status_sync};

use super::sync_target_config::{
    assert_artifact_outside_protected_data_zone, check_snapshot_dir_present, now_ts,
    open_target_file, record_pull_items, unique_run_token,
};
#[cfg(test)]
use super::sync_target_config::{
    assert_config_no_secret_plaintext, load_config, validate_schedule,
    SyncScheduleFile,
};
pub(crate) use super::sync_target_config::{
    conflicts_impl, load_config_file, save_config_file, status_impl, try_acquire_sync_run,
    SyncConfigFile, SCHEDULE_DEFAULT_INTERVAL_MINUTES, SCHEDULE_INTERVAL_MINUTES,
};

use super::sync_target_github::github_test;
pub(crate) use super::sync_target_github::{append_transport_journal, GitHubTarget};
#[cfg(test)]
use super::sync_target_github::{
    base64_decode, choose_transfer_path, classify_status, encode_path, is_github_endpoint,
    strip_whitespace, validate_github_config, verify_manifest_digest, GitHubConfig, TransferPath,
    CONTENTS_API_MAX_BYTES, GITHUB_ENDPOINT,
};

use super::sync_target_local::{assert_local_target_scope, local_test, LOCAL_WALK_MAX_DEPTH};
pub(crate) use super::sync_target_local::{
    is_local_endpoint, validate_local_config, LocalFolderTarget,
};
#[cfg(test)]
pub(crate) use super::sync_target_local::{LocalFolderConfig, LOCAL_ENDPOINT};

pub(crate) use super::sync_target_webdav::WebDavTarget;
#[cfg(test)]
use super::sync_target_webdav::{
    base64_encode, build_sync_http_client, encode_authorization, extract_hrefs,
    read_response_bounded, SYNC_MAX_METADATA_BYTES,
};

/// 传输配置文件名（与项目内既有配置同族）。
pub const SYNC_CONFIG_FILE: &str = ".niko-buddy/sync-config.json";

/// 传输 journal（会话态、可清、**非第二真源**）。
pub const SYNC_JOURNAL_FILE: &str = ".novel/sync-journal.jsonl";

/// 逐项 journal（G2b：每批次逐项状态 / 裁决 / actor / 时间）。
///
/// 与 [`SYNC_JOURNAL_FILE`] **分文件**：`local_state` / `local_revision` 以传输 journal
/// 的单调版本水位为准，逐项行混进去会污染水位（判新旧只能靠传输记录）。
pub const SYNC_ITEM_JOURNAL_FILE: &str = ".novel/sync-item-journal.jsonl";

/// 冲突副本前缀：`.conflict-<device>-<timestamp>`。
pub const CONFLICT_PREFIX: &str = ".conflict-";

/// 远端块目录名（与归档布局一致：清单与内容分离）。
pub const REMOTE_BLOCKS_DIR: &str = "blocks";

/// 远端清单文件名。
pub const REMOTE_MANIFEST_FILE: &str = "manifest.json";

/// 版本目录前缀（远端以 `rev-<n>/` 承载单调版本）。
pub const REMOTE_REVISION_PREFIX: &str = "rev-";

// ── 传输目标抽象 ───────────────────────────────────────────────────────────

/// 传输目标（远端对象存储的最小面）。
///
/// 只保留三原语：列举、读取、写入。没有 delete —— 远端删除不在本能力语义内
/// （冲突副本与旧版本必须可追溯，「保留两者」是默认裁决）。
#[allow(async_fn_in_trait)]
pub trait SyncTarget {
    /// 列举 `path` 前缀下的对象键（相对目标根，POSIX 分隔符）。
    async fn list(&self, path: &str) -> Result<Vec<String>, String>;
    /// 读取单个对象的字节。
    async fn get(&self, path: &str) -> Result<Vec<u8>, String>;
    /// 写入单个对象。
    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String>;
}

// ── 目标收敛：三传输实现 → 一个 [`ConfiguredTarget`] ──────────────────────────

/// 由配置选出的传输目标（三种实现的枚举包装）。
///
/// 存在理由：`SyncTarget` 的 async 方法不可直接做 trait object，而调度器与命令层
/// 都需要「按配置选一个目标，然后走既有编排」。枚举 + 转发把选型收敛到一处，
/// 于是 `push_impl` / `pull_impl` 的调用方不再各自 `match endpoint`（此前
/// `sync_push` / `sync_pull` 各有一份重复分派）。
pub enum ConfiguredTarget {
    /// WebDAV 远端。
    WebDav(WebDavTarget),
    /// GitHub 私有仓。
    GitHub(GitHubTarget),
    /// 本地文件夹。
    Local(LocalFolderTarget),
}

impl SyncTarget for ConfiguredTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        match self {
            ConfiguredTarget::WebDav(target) => target.list(path).await,
            ConfiguredTarget::GitHub(target) => target.list(path).await,
            ConfiguredTarget::Local(target) => target.list(path).await,
        }
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        match self {
            ConfiguredTarget::WebDav(target) => target.get(path).await,
            ConfiguredTarget::GitHub(target) => target.get(path).await,
            ConfiguredTarget::Local(target) => target.get(path).await,
        }
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        match self {
            ConfiguredTarget::WebDav(target) => target.put(path, bytes).await,
            ConfiguredTarget::GitHub(target) => target.put(path, bytes).await,
            ConfiguredTarget::Local(target) => target.put(path, bytes).await,
        }
    }
}

/// 按 `endpoint` 构造传输目标（配置期校验已在 [`load_config_file`] 内完成）。
pub fn build_target(
    file: &SyncConfigFile,
    project_path: &Path,
) -> Result<ConfiguredTarget, String> {
    if file.is_local() {
        let local = file.local.as_ref().ok_or_else(|| {
            "[sync_target] endpoint=local requires a local block {localPath}".to_string()
        })?;
        return Ok(ConfiguredTarget::Local(LocalFolderTarget::new(
            local,
            &file.credential_ref,
        )?));
    }
    if file.is_github() {
        let github = file
            .github
            .as_ref()
            .ok_or_else(|| "[sync_target] endpoint=github requires a github block".to_string())?;
        return Ok(ConfiguredTarget::GitHub(
            GitHubTarget::new(github, &file.credential_ref)?.with_journal_root(project_path),
        ));
    }
    let config = file.transport_config();
    Ok(ConfiguredTarget::WebDav(WebDavTarget::new(
        &config.endpoint,
        &config.root,
        &config.credential_ref,
    )))
}

/// 按已启用配置推送导出产物（命令层与调度器共用同一入口）。
pub async fn push_configured(
    project_path: &Path,
    artifact_path: &Path,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPushResult, String> {
    let project_owned = project_path.to_path_buf();
    let file = tokio::task::spawn_blocking(move || open_target_file(&project_owned))
        .await
        .map_err(|e| format!("[sync_target] open target config task join error: {e}"))??;
    let target = build_target(&file, project_path)?;
    if let ConfiguredTarget::Local(ref local_target) = target {
        assert_local_target_scope(local_target.root(), crate::fs_scope::Access::Write)?;
    }
    push_impl(&target, project_path, artifact_path, device_id, timestamp).await
}

/// 按已启用配置拉取（命令层与调度器共用同一入口；冲突 / journal 语义零改动）。
pub async fn pull_configured(
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    let project_owned = project_path.to_path_buf();
    let file = tokio::task::spawn_blocking(move || open_target_file(&project_owned))
        .await
        .map_err(|e| format!("[sync_target] open target config task join error: {e}"))??;
    let target = build_target(&file, project_path)?;
    if let ConfiguredTarget::Local(ref local_target) = target {
        assert_local_target_scope(local_target.root(), crate::fs_scope::Access::Read)?;
    }
    pull_impl(&target, project_path, manifest_id, device_id, timestamp).await
}

// ── 配置 / 守卫 / 版本裁决 / journal / 远端布局 / 结果 DTO ────────────────────

// M3-3：决策纯支撑层已剥离至 `sync_target_decision.rs`——增量剥离先例模式：新文件 + 原文件 re-export，外部 import 面零变化。
// 留守原文件：6 个 Tauri 命令（sync_configure/sync_test/sync_status/sync_push/sync_pull/sync_conflicts）、
// `status_impl` / `push_impl` / `pull_impl` / `conflicts_impl` 等 IO 执行层与 `WebDavTarget` 传输实现。
pub use super::sync_target_decision::{
    append_item_journal, append_journal, apply_item_decisions_impl, assert_local_target_allowed,
    assert_no_secret_plaintext, assert_remote_key_allowed, batch_id_of, batches_impl, decide_pull,
    parse_remote_revision, remote_revision_dir, try_base_state_before, try_local_state,
    try_read_journal, validate_config, PullDecision, RevisionState, SyncBatch, SyncConfig,
    SyncConflict, SyncItemDecisionRequest, SyncItemDecisionResult, SyncItemRecord,
    SyncJournalEntry, SyncPullResult, SyncPushResult, SyncStatus, SyncTestResult,
    ITEM_STATUS_APPLIED, ITEM_STATUS_KEEP_BOTH, ITEM_STATUS_REFUSED,
};
#[cfg(test)]
use super::sync_target_decision::{local_state, read_journal};

// M3-3 注：`conflict_file_name` / `journal_line` 留守本文件（未随块迁移）：
// 其唯一非单测调用者（`decide_pull` / `append_journal`）已迁入 `sync_target_decision`；
// 若随块迁移，本文件的 `pub use` 回引将无引用并触发 `-D warnings` 下 unused_imports 硬门。
// 两函数仍被新文件经 `super::sync_target::…` 回引，调用路径不变。

/// 冲突副本文件名：`.conflict-<device>-<timestamp>`。
pub fn conflict_file_name(device_id: &str, timestamp: &str) -> Result<String, String> {
    let device: String = device_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if device.is_empty() {
        return Err("[sync_target] device id must yield a non-empty safe token".to_string());
    }
    let ts: String = timestamp
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    if !ts.chars().any(|c| c.is_ascii_digit()) {
        return Err("[sync_target] timestamp must contain digits".to_string());
    }
    Ok(format!("{CONFLICT_PREFIX}{device}-{ts}"))
}

/// 序列化为单行 JSONL。
pub fn journal_line(entry: &SyncJournalEntry) -> Result<String, String> {
    serde_json::to_string(entry).map_err(|e| format!("[sync_target] journal encode failed: {e}"))
}

// ── Tauri commands：配置 / 测试 / 状态 ─────────────────────────────────────

/// 保存云端备份配置。
///
/// `endpoint == "github"` 时 payload 为 `{endpoint, root, credential_ref, enabled,
/// github: {owner, repo, branch, pathPrefix}}`；`credential_ref` 必须是
/// `nb:github:<account>`，否则**配置期**即拒绝（[`validate_github_config`]）。
#[tauri::command]
pub async fn sync_configure(project_path: String, config: SyncConfigFile) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("sync_configure", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        if config.is_local() {
            let local = config
                .local
                .as_ref()
                .ok_or_else(|| "[sync_target] endpoint=local requires a local block".to_string())?;
            let local_root = validate_local_config(local, &config.credential_ref)?;
            assert_local_target_scope(&local_root, crate::fs_scope::Access::Write)?;
        }
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_configure", || {
                save_config_file(Path::new(&project_path), &config)
            })
        })
        .await
        .map_err(|e| format!("[sync_target] sync_configure blocking task join error: {e}"))?
    })
    .await
}

/// 读回落盘配置（含 `github` / `local` / `schedule` 块）。
///
/// 为什么需要这个出口：`sync_status` 只报有效前缀（`root`），不足以让 UI 编辑
/// GitHub 的 owner/repo/branch 或本地文件夹路径。本命令把落盘形态原样返回，
/// 且**仍经完整校验**（非法配置不静默降级，直接报错）。
///
/// G2a：`endpoint == "local"` 的 payload 为 `{endpoint, root, credential_ref: "",
/// enabled, local: {localPath}}`——`localPath` 必须是绝对路径且不含 `..`，
/// 凭据引用必须为空串（[`validate_local_config`]）。`schedule: {intervalMinutes}`
/// 可选，只接受 15 / 30 / 60 三档（[`validate_schedule`]）。
#[tauri::command]
pub async fn sync_config_read(project_path: String) -> Result<Option<SyncConfigFile>, String> {
    crate::panic_guard::run_guarded_async("sync_config_read", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_config_read", || {
                load_config_file(Path::new(&project_path))
            })
        })
        .await
        .map_err(|e| format!("[sync_target] sync_config_read blocking task join error: {e}"))?
    })
    .await
}

/// 连接测试。凭据不可用时**不降级**：直接回报不可用并要求关闭该目标。
#[tauri::command]
pub async fn sync_test(project_path: String) -> Result<SyncTestResult, String> {
    crate::panic_guard::run_guarded_async("sync_test", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        let project_for_load = PathBuf::from(&project_path);
        let (file_opt, credential_available) = tokio::task::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_test", || {
                let file = load_config_file(&project_for_load)?;
                let cred_ok = if file.is_some() {
                    store_status_sync() && is_available_sync()
                } else {
                    false
                };
                Ok((file, cred_ok))
            })
        })
        .await
        .map_err(|e| format!("[sync_target] sync_test blocking task join error: {e}"))??;

        let Some(file) = file_opt else {
            return Ok(SyncTestResult {
                ok: false,
                endpoint: String::new(),
                root: String::new(),
                credential_available: false,
                reachable: false,
                object_count: 0,
                message: "[sync_target] cloud backup is not configured".to_string(),
            });
        };
        let project = Path::new(&project_path);
        if file.is_local() {
            let local = file
                .local
                .as_ref()
                .ok_or_else(|| "[sync_target] endpoint=local requires a local block".to_string())?;
            return local_test(local, &file.credential_ref).await;
        }
        if file.is_github() {
            let github = file.github.as_ref().ok_or_else(|| {
                "[sync_target] endpoint=github requires a github block".to_string()
            })?;
            return github_test(project, github, &file.credential_ref, credential_available).await;
        }
        let config = file.transport_config();
        let target = WebDavTarget::new(&config.endpoint, &config.root, &config.credential_ref);
        let (reachable, object_count, message) = if !credential_available {
            (
                false,
                0usize,
                "[sync_target] credential store unavailable; keep this cloud backup target disabled"
                    .to_string(),
            )
        } else {
            match target.list("").await {
                Ok(objects) => (true, objects.len(), "[sync_target] reachable".to_string()),
                Err(reason) => (false, 0usize, reason),
            }
        };
        Ok(SyncTestResult {
            ok: reachable && credential_available,
            endpoint: config.endpoint,
            root: config.root,
            credential_available,
            reachable,
            object_count,
            message,
        })
    })
    .await
}

/// 传输状态（不触网）。
#[tauri::command]
pub async fn sync_status(project_path: String) -> Result<SyncStatus, String> {
    crate::panic_guard::run_guarded_async("sync_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_status", || status_impl(Path::new(&project_path)))
        })
        .await
        .map_err(|e| format!("[sync_target] sync_status blocking task join error: {e}"))?
    })
    .await
}

// ── 推送 ───────────────────────────────────────────────────────────────────

/// 推送：以**既有导出产物**为唯一同步对象，经块寻址分块。
///
/// `artifact_path` 显式传入而非猜测目录：既保证「唯一同步对象」可审计，
/// 也避免把「导出目录约定」这种易漂移的假设写进传输层。
///
/// 远端布局 `manifest` 与 `blocks` 分离、块以内容哈希命名；**manifest 最后写**
/// （半途中断的远端版本不会被误认为完整）。
#[tauri::command]
pub async fn sync_push(
    project_path: String,
    artifact_path: String,
    device_id: String,
) -> Result<SyncPushResult, String> {
    crate::panic_guard::run_guarded_async("sync_push", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        crate::fs_scope::assert_path(Path::new(&artifact_path), crate::fs_scope::Access::Read)?;
        let timestamp = now_ts();
        push_configured(
            Path::new(&project_path),
            Path::new(&artifact_path),
            &device_id,
            &timestamp,
        )
        .await
    })
    .await
}

/// [`sync_push`] 的同步实现（目标可注入，便于测试）。
///
/// **互斥**：入口即尝试取得该项目的同步互斥权（F-009）。推送 / 拉取共用同一把锁，
/// 所以手动同步与后台调度不会在同一项目上并发改暂存目录 / revision 水位 / journal。
pub async fn push_impl<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    artifact_path: &Path,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPushResult, String> {
    let _guard = try_acquire_sync_run(project_path)?;
    if artifact_path
        .to_string_lossy()
        .chars()
        .any(|c| c == '\0' || c.is_control())
    {
        return Err(
            "[sync_target] export artifact path must not contain control characters".to_string(),
        );
    }
    let project_for_check = project_path.to_path_buf();
    let artifact_for_check = artifact_path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let meta = fs::symlink_metadata(&artifact_for_check).map_err(|_| {
            format!(
                "[sync_target] export artifact not found: {} (run an export first)",
                artifact_for_check.display()
            )
        })?;
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            return Err(format!(
                "[sync_target] export artifact must not be a symlink or reparse point: {}",
                artifact_for_check.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!(
                "[sync_target] export artifact not found: {} (run an export first)",
                artifact_for_check.display()
            ));
        }
        if let Ok(rel) = artifact_for_check.strip_prefix(&project_for_check) {
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(
                &project_for_check,
                &artifact_for_check,
            )?;
            let rel_posix = rel.to_string_lossy().replace('\\', "/");
            if crate::agent_gate::is_protected_target(&rel_posix) {
                return Err(format!(
                    "[sync_target] export artifact must not reside in a protected truth surface: {}",
                    artifact_for_check.display()
                ));
            }
        }
        assert_artifact_outside_protected_data_zone(&artifact_for_check)?;
        Ok(())
    })
    .await
    .map_err(|e| format!("[sync_target] inspect artifact task join error: {e}"))??;

    let manifest_id = artifact_path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .filter(|stem| !stem.is_empty())
        .ok_or_else(|| "[sync_target] artifact has no usable file stem".to_string())?;
    crate::agent_gate_policy::validate_safe_single_segment(&manifest_id, "manifest_id")?;
    let file_name = artifact_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .ok_or_else(|| "[sync_target] artifact has no file name".to_string())?;
    crate::agent_gate_policy::validate_safe_single_segment(&file_name, "artifact file name")?;

    // 暂存目录不可碰撞：时间戳只到秒，加 pid + 进程内序号（即使互斥失效/跨进程也不撞）。
    let staging = project_path.join(format!(".sync-staging-{}", unique_run_token(timestamp)));
    let staging_init = staging.clone();
    let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(&staging_init)).await;
    let outcome = push_staged(
        target,
        project_path,
        &staging,
        artifact_path,
        &file_name,
        &manifest_id,
        device_id,
        timestamp,
    )
    .await;
    let staging_cleanup = staging.clone();
    let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(&staging_cleanup)).await;
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn push_staged<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    staging: &Path,
    artifact_path: &Path,
    file_name: &str,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPushResult, String> {
    let started = std::time::Instant::now();
    let staging_for_pack = staging.to_path_buf();
    let artifact_for_pack = artifact_path.to_path_buf();
    let file_name_for_pack = file_name.to_string();
    let project_for_state = project_path.to_path_buf();
    let manifest_id_for_state = manifest_id.to_string();
    let (manifest, base, next_revision) = tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&staging_for_pack)
            .map_err(|e| format!("[sync_target] create staging failed: {e}"))?;
        fs::copy(
            &artifact_for_pack,
            staging_for_pack.join(&file_name_for_pack),
        )
        .map_err(|e| format!("[sync_target] stage artifact failed: {e}"))?;
        let manifest = archive::build_manifest(&staging_for_pack)?;
        archive::pack_blocks(&staging_for_pack, &manifest, &staging_for_pack)?;
        let base = try_local_state(&project_for_state, &manifest_id_for_state)?;
        let next_revision = base.revision + 1;
        Ok::<(archive::ArchiveManifest, RevisionState, u64), String>((
            manifest,
            base,
            next_revision,
        ))
    })
    .await
    .map_err(|e| format!("[sync_target] stage push task join error: {e}"))??;

    // G2b 基线指针：本次推送所基于的**本地态**（首次推送 → rev 0 且无指纹）。
    let base_content_hash = if base.content_hash.is_empty() {
        None
    } else {
        Some(base.content_hash.clone())
    };

    // F-010：内容未变则**不抬版本、不重传、不写 journal**。
    if base.revision > 0
        && !base.content_hash.is_empty()
        && base.content_hash == manifest.content_digest
    {
        return Ok(SyncPushResult {
            manifest_id: manifest_id.to_string(),
            revision: base.revision,
            content_hash: manifest.content_digest.clone(),
            block_count: manifest.blocks.len(),
            total_bytes: 0,
            remote_prefix: remote_revision_dir(manifest_id, base.revision),
            unchanged: true,
        });
    }

    let revision = next_revision;
    let prefix = remote_revision_dir(manifest_id, revision);

    let mut total_bytes = 0u64;
    for block in &manifest.blocks {
        let key = format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash);
        assert_remote_key_allowed(&key)?;
        let block_path = staging.join(REMOTE_BLOCKS_DIR).join(&block.hash);
        let bytes = tokio::task::spawn_blocking(move || {
            fs::read(&block_path)
                .map_err(|e| format!("[sync_target] read staged block failed: {e}"))
        })
        .await
        .map_err(|e| format!("[sync_target] read staged block task join error: {e}"))??;
        total_bytes += bytes.len() as u64;
        target.put(&key, &bytes).await?;
    }
    // 清单最后写（提交点）。
    let manifest_key = format!("{prefix}/{REMOTE_MANIFEST_FILE}");
    assert_remote_key_allowed(&manifest_key)?;
    let manifest_path = staging.join(REMOTE_MANIFEST_FILE);
    let encoded = tokio::task::spawn_blocking(move || {
        fs::read(&manifest_path)
            .map_err(|e| format!("[sync_target] read staged manifest failed: {e}"))
    })
    .await
    .map_err(|e| format!("[sync_target] read staged manifest task join error: {e}"))??;
    target.put(&manifest_key, &encoded).await?;

    // G2b：推送成功后回填 base 指针（`base_rev` / `base_content_hash`）与逐项 journal。
    let project_for_journal = project_path.to_path_buf();
    let manifest_id_owned = manifest_id.to_string();
    let device_id_owned = device_id.to_string();
    let timestamp_owned = timestamp.to_string();
    let content_digest = manifest.content_digest.clone();
    let file_name_owned = file_name.to_string();
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let base_rev = base.revision;
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        append_journal(
            &project_for_journal,
            &SyncJournalEntry {
                manifest_id: manifest_id_owned.clone(),
                revision,
                device_id: device_id_owned.clone(),
                direction: "push".to_string(),
                ts: timestamp_owned.clone(),
                content_hash: content_digest,
                base_rev: Some(base_rev),
                base_content_hash,
            },
        )?;
        append_item_journal(
            &project_for_journal,
            &SyncItemRecord {
                batch_id: batch_id_of(&manifest_id_owned, &timestamp_owned, "push"),
                manifest_id: manifest_id_owned,
                revision,
                direction: "push".to_string(),
                ts: timestamp_owned,
                device_id: device_id_owned,
                path: file_name_owned,
                status: ITEM_STATUS_APPLIED.to_string(),
                duration_ms: elapsed_ms,
                error: None,
                decision: None,
                actor: None,
                decided_at: None,
            },
        )
    })
    .await
    .map_err(|e| format!("[sync_target] write push journal task join error: {e}"))??;

    Ok(SyncPushResult {
        manifest_id: manifest_id.to_string(),
        revision,
        content_hash: manifest.content_digest.clone(),
        block_count: manifest.blocks.len(),
        total_bytes,
        remote_prefix: prefix,
        unchanged: false,
    })
}

// ── 拉取 ───────────────────────────────────────────────────────────────────

/// 拉取：显式确认的恢复动作，表现为**快照入库**（`.novel/snapshots/`），
/// 绝不替换工作文件树；远端更旧时拒绝覆盖本地新态。
#[tauri::command]
pub async fn sync_pull(
    project_path: String,
    manifest_id: String,
    device_id: String,
) -> Result<SyncPullResult, String> {
    crate::panic_guard::run_guarded_async("sync_pull", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let timestamp = now_ts();
        pull_configured(
            Path::new(&project_path),
            &manifest_id,
            &device_id,
            &timestamp,
        )
        .await
    })
    .await
}

/// [`sync_pull`] 的同步实现（目标可注入）。
///
/// **互斥**：与 [`push_impl`] 共用同一把项目级锁（F-009）。
pub async fn pull_impl<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    let _guard = try_acquire_sync_run(project_path)?;
    crate::agent_gate_policy::validate_safe_single_segment(manifest_id, "manifest_id")?;
    let keys = target.list(manifest_id).await?;
    let remote_revision = keys
        .iter()
        .filter_map(|key| parse_remote_revision(key))
        .max()
        .ok_or_else(|| {
            format!("[sync_target] no remote revision found for manifest {manifest_id}")
        })?;
    let prefix = remote_revision_dir(manifest_id, remote_revision);

    let manifest_bytes = target
        .get(&format!("{prefix}/{REMOTE_MANIFEST_FILE}"))
        .await?;
    let manifest: archive::ArchiveManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("[sync_target] remote manifest parse failed: {e}"))?;
    archive::validate_manifest(&manifest)?;

    // F-010：远端版本与本地一致、且该版本的快照目录已存在（已入库过）→ 什么都不做。
    let project_for_check = project_path.to_path_buf();
    let manifest_id_for_check = manifest_id.to_string();
    let (local, snapshot_present) = tokio::task::spawn_blocking(move || {
        let local = try_local_state(&project_for_check, &manifest_id_for_check)?;
        let snapshot_path = project_for_check.join(".novel/snapshots").join(format!(
            "remote-{manifest_id_for_check}-rev-{remote_revision}"
        ));
        let snapshot_present = check_snapshot_dir_present(&snapshot_path)?;
        Ok::<(RevisionState, bool), String>((local, snapshot_present))
    })
    .await
    .map_err(|e| format!("[sync_target] pull precheck task join error: {e}"))??;
    if snapshot_present
        && local.revision == remote_revision
        && local.content_hash == manifest.content_digest
    {
        return Ok(SyncPullResult {
            manifest_id: manifest_id.to_string(),
            remote_revision,
            decision: "unchanged".to_string(),
            snapshot_dir: None,
            conflict_path: None,
            message:
                "[sync_target] remote revision matches the local state and is already snapshotted; nothing to do"
                    .to_string(),
        });
    }

    // 远端任一副本皆非真值 → 逐块校验后才落地。
    // 暂存目录不可碰撞：时间戳只到秒，加 pid + 进程内序号（F-009）。
    let remote_staging = project_path.join(format!(".sync-pull-{}", unique_run_token(timestamp)));
    let staging_init = remote_staging.clone();
    let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(&staging_init)).await;
    let result = pull_verified(
        target,
        project_path,
        &remote_staging,
        manifest_id,
        remote_revision,
        &prefix,
        &manifest,
        &manifest_bytes,
        device_id,
        timestamp,
    )
    .await;
    let staging_cleanup = remote_staging.clone();
    let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(&staging_cleanup)).await;
    result
}

#[allow(clippy::too_many_arguments)]
async fn stage_verified_pull_blocks<T: SyncTarget>(
    target: &T,
    remote_staging: &Path,
    prefix: &str,
    manifest: &archive::ArchiveManifest,
) -> Result<(), String> {
    let blocks_dir = remote_staging.join(REMOTE_BLOCKS_DIR);
    tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&blocks_dir)
            .map_err(|e| format!("[sync_target] create pull staging failed: {e}"))
    })
    .await
    .map_err(|e| format!("[sync_target] pull staging dir task join error: {e}"))??;

    for block in &manifest.blocks {
        crate::agent_gate_policy::validate_safe_single_segment(&block.hash, "block hash")?;
        let key = format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash);
        let bytes = target.get(&key).await?;
        if archive::block_hash(&bytes) != block.hash {
            return Err(format!(
                "[sync_target] remote block {} failed hash verification",
                block.hash
            ));
        }
        let staging_root = remote_staging.to_path_buf();
        let block_dest = remote_staging.join(REMOTE_BLOCKS_DIR).join(&block.hash);
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(&staging_root, &block_dest)?;
            crate::commands::fs::write_atomic_physical_bytes(&block_dest, &bytes)
                .map_err(|e| format!("[sync_target] write pull staging failed: {e}"))
        })
        .await
        .map_err(|e| format!("[sync_target] write pull staging task join error: {e}"))??;
    }
    Ok(())
}

struct PullCommitCtx<'a> {
    project_path: &'a Path,
    remote_staging: &'a Path,
    manifest_id: &'a str,
    remote_revision: u64,
    manifest: &'a archive::ArchiveManifest,
    manifest_bytes: &'a [u8],
    device_id: &'a str,
    timestamp: &'a str,
    base_rev: Option<u64>,
    base_content_hash: Option<String>,
    elapsed_ms: u64,
}

fn prepare_pull_commit_dir(
    ctx: &PullCommitCtx<'_>,
    target_dir: &Path,
    manifest_dest: &Path,
    dir_label: &str,
) -> Result<(), String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(ctx.project_path, target_dir)?;
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("[sync_target] create {dir_label} dir failed: {e}"))?;
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(ctx.project_path, target_dir)?;
    copy_dir(ctx.remote_staging, target_dir)?;
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(ctx.project_path, manifest_dest)
}

fn record_pull_commit_outcome(
    ctx: &PullCommitCtx<'_>,
    revision: u64,
    direction: &str,
    item_status: &str,
) -> Result<(), String> {
    append_journal(
        ctx.project_path,
        &SyncJournalEntry {
            manifest_id: ctx.manifest_id.to_string(),
            revision,
            device_id: ctx.device_id.to_string(),
            direction: direction.to_string(),
            ts: ctx.timestamp.to_string(),
            content_hash: ctx.manifest.content_digest.clone(),
            base_rev: ctx.base_rev,
            base_content_hash: ctx.base_content_hash.clone(),
        },
    )?;
    record_pull_items(
        ctx.project_path,
        ctx.manifest_id,
        revision,
        direction,
        ctx.device_id,
        ctx.timestamp,
        ctx.manifest,
        item_status,
        ctx.elapsed_ms,
    )
}

fn commit_refused_pull(
    ctx: &PullCommitCtx<'_>,
    local_rev: u64,
    remote_rev: u64,
) -> Result<SyncPullResult, String> {
    record_pull_commit_outcome(ctx, remote_rev, "refused", ITEM_STATUS_REFUSED)?;
    Ok(SyncPullResult {
        manifest_id: ctx.manifest_id.to_string(),
        remote_revision: ctx.remote_revision,
        decision: "refuse_stale".to_string(),
        snapshot_dir: None,
        conflict_path: None,
        message: format!(
            "[sync_target] remote revision {remote_rev} is older than local {local_rev}; local newer state preserved"
        ),
    })
}

fn commit_pull_decision(
    ctx: &PullCommitCtx<'_>,
    decision: PullDecision,
) -> Result<SyncPullResult, String> {
    let project_path = ctx.project_path;
    let manifest_id = ctx.manifest_id;
    let remote_revision = ctx.remote_revision;
    match decision {
        PullDecision::RefuseStale { local, remote } => commit_refused_pull(ctx, local, remote),
        PullDecision::KeepBoth { conflict_name } => {
            let conflict_dir = project_path.join(".novel").join(&conflict_name);
            let manifest_dest = conflict_dir.join(REMOTE_MANIFEST_FILE);
            assert_local_target_allowed(&manifest_dest)?;
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            prepare_pull_commit_dir(ctx, &conflict_dir, &manifest_dest, "conflict")?;
            crate::commands::fs::write_atomic_physical_bytes(&manifest_dest, ctx.manifest_bytes)
                .map_err(|e| format!("[sync_target] write conflict manifest failed: {e}"))?;
            record_pull_commit_outcome(ctx, remote_revision, "conflict", ITEM_STATUS_KEEP_BOTH)?;
            Ok(SyncPullResult {
                manifest_id: manifest_id.to_string(),
                remote_revision,
                decision: "keep_both".to_string(),
                snapshot_dir: None,
                conflict_path: Some(conflict_dir.to_string_lossy().replace('\\', "/")),
                message:
                    "[sync_target] diverged content at the same revision; both copies preserved"
                        .to_string(),
            })
        }
        PullDecision::Apply => {
            let snapshot_dir = project_path
                .join(".novel/snapshots")
                .join(format!("remote-{manifest_id}-rev-{remote_revision}"));
            let manifest_dest = snapshot_dir.join(REMOTE_MANIFEST_FILE);
            assert_local_target_allowed(&manifest_dest)?;
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            prepare_pull_commit_dir(ctx, &snapshot_dir, &manifest_dest, "snapshot")?;
            crate::commands::fs::write_atomic_physical_bytes(&manifest_dest, ctx.manifest_bytes)
                .map_err(|e| format!("[sync_target] write snapshot manifest failed: {e}"))?;
            record_pull_commit_outcome(ctx, remote_revision, "pull", ITEM_STATUS_APPLIED)?;
            Ok(SyncPullResult {
                manifest_id: manifest_id.to_string(),
                remote_revision,
                decision: "apply".to_string(),
                snapshot_dir: Some(snapshot_dir.to_string_lossy().replace('\\', "/")),
                conflict_path: None,
                message: "[sync_target] restored as a snapshot (no working tree replacement)"
                    .to_string(),
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn pull_verified<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    remote_staging: &Path,
    manifest_id: &str,
    remote_revision: u64,
    prefix: &str,
    manifest: &archive::ArchiveManifest,
    manifest_bytes: &[u8],
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    stage_verified_pull_blocks(target, remote_staging, prefix, manifest).await?;

    // 所有网络 IO 已完成；以下决策与本地落盘全部在同步 `spawn_blocking` 内执行，
    // 持 T4 `FILE_MUTATION_LOCK` 原子写入且绝不跨 `.await`。
    let project_owned = project_path.to_path_buf();
    let staging_owned = remote_staging.to_path_buf();
    let manifest_id_owned = manifest_id.to_string();
    let manifest_owned = manifest.clone();
    let manifest_bytes_owned = manifest_bytes.to_vec();
    let device_id_owned = device_id.to_string();
    let timestamp_owned = timestamp.to_string();
    tokio::task::spawn_blocking(move || -> Result<SyncPullResult, String> {
        let project_path = project_owned.as_path();
        let manifest_id = manifest_id_owned.as_str();
        let local = try_local_state(project_path, manifest_id)?;
        let remote = RevisionState {
            revision: remote_revision,
            content_hash: manifest_owned.content_digest.clone(),
        };
        // G2b 基线指针：本批次所基于的上一版本（无更早记录 → 无 base，不编造）。
        let base = try_base_state_before(project_path, manifest_id, remote_revision)?;
        let started = std::time::Instant::now();
        let decision = decide_pull(&local, &remote, &device_id_owned, &timestamp_owned)?;
        let ctx = PullCommitCtx {
            project_path,
            remote_staging: staging_owned.as_path(),
            manifest_id,
            remote_revision,
            manifest: &manifest_owned,
            manifest_bytes: &manifest_bytes_owned,
            device_id: &device_id_owned,
            timestamp: &timestamp_owned,
            base_rev: base.as_ref().map(|state| state.revision),
            base_content_hash: base.as_ref().map(|state| state.content_hash.clone()),
            elapsed_ms: started.elapsed().as_millis() as u64,
        };
        commit_pull_decision(&ctx, decision)
    })
    .await
    .map_err(|e| format!("[sync_target] pull commit task join error: {e}"))?
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    for entry in walkdir::WalkDir::new(from)
        .follow_links(false)
        .max_depth(LOCAL_WALK_MAX_DEPTH)
    {
        let entry = entry.map_err(|e| format!("[sync_target] walk failed: {e}"))?;
        if entry.path_is_symlink()
            || crate::agent_gate_policy::is_symlink_or_reparse_point(entry.path())
        {
            return Err(format!(
                "[sync_target] refusing to copy symlink entry: {}",
                entry.path().display()
            ));
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(from)
            .map_err(|e| format!("[sync_target] strip_prefix failed: {e}"))?;
        let destination = to.join(relative);
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(to, &destination)?;
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("[sync_target] create {} failed: {e}", parent.display()))?;
        }
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(to, &destination)?;
        let bytes = fs::read(entry.path())
            .map_err(|e| format!("[sync_target] read {} failed: {e}", entry.path().display()))?;
        crate::commands::fs::write_atomic_physical_bytes(&destination, &bytes)
            .map_err(|e| format!("[sync_target] copy {} failed: {e}", destination.display()))?;
    }
    Ok(())
}

// ── 冲突裁决 ───────────────────────────────────────────────────────────────

/// 列出本地冲突副本（默认裁决恒为「保留两者」）。
#[tauri::command]
pub async fn sync_conflicts(project_path: String) -> Result<Vec<SyncConflict>, String> {
    crate::panic_guard::run_guarded_async("sync_conflicts", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_conflicts", || {
                conflicts_impl(Path::new(&project_path))
            })
        })
        .await
        .map_err(|e| format!("[sync_target] sync_conflicts blocking task join error: {e}"))?
    })
    .await
}

/// 批次明细默认回看批数（UI 首屏足够；超过即截断，不扫全部历史）。
pub const BATCH_DETAIL_LIMIT: usize = 20;

// ── 批次明细与逐项裁决（G2b） ───────────────────────────────────────────────

/// 批次明细：逐批次返回传输结果 + 逐项结果（含双改项的 base 语义）。
///
/// 只读：不写 journal、不改任何落盘物。老批次缺 `base_rev` / `base_content_hash`
/// → `base_available = false`（**不迁移、不重写历史批次**）。
#[tauri::command]
pub async fn sync_batches(project_path: String) -> Result<Vec<SyncBatch>, String> {
    crate::panic_guard::run_guarded_async("sync_batches", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_batches", || {
                batches_impl(Path::new(&project_path), BATCH_DETAIL_LIMIT)
            })
        })
        .await
        .map_err(|e| format!("[sync_target] sync_batches blocking task join error: {e}"))?
    })
    .await
}

/// 逐项裁决落盘（pick-and-apply）：每项独立落盘 + 回写逐项 journal。
///
/// - 默认裁决恒为 `keep_both`；`pick_mine` / `pick_theirs` 必须显式传入且带 `actor`。
/// - 无 base 指针的批次只接受 `keep_both`（无 base 禁覆盖）。
/// - 任一单项失败不滚整体：其余项继续，失败项标 `error` 可原样重试。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sync_apply_per_item_decision(
    project_path: String,
    manifest_id: String,
    revision: u64,
    direction: String,
    ts: String,
    device_id: String,
    actor: String,
    items: Vec<SyncItemDecisionRequest>,
) -> Result<Vec<SyncItemDecisionResult>, String> {
    crate::panic_guard::run_guarded_async("sync_apply_per_item_decision", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("sync_apply_per_item_decision", || {
                apply_item_decisions_impl(
                    Path::new(&project_path),
                    &manifest_id,
                    revision,
                    &direction,
                    &ts,
                    &device_id,
                    &actor,
                    &items,
                    &now_ts(),
                )
            })
        })
        .await
        .map_err(|e| {
            format!("[sync_target] sync_apply_per_item_decision blocking task join error: {e}")
        })?
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "sync_target_tests.rs"]
mod tests;

/// A-F-004 真机冒烟（**默认忽略**）：真实 HTTP WebDAV 靶端上的 推送 / 拉取 / 冲突保留。
///
/// ```text
/// cd Niko Buddy
/// node scripts/smoke-webdav-server.mjs 8792 .smoke-webdav smoke-webdav.jsonl smoke-user:smoke-pass &
/// cd src-tauri
/// cargo test --lib sync_target::webdav_smoke -- --ignored --nocapture
/// ```
///
/// 与同文件 `tests` 模块的区别：那些用例用 `MemoryTarget` 验证**语义**；本模块用真实的
/// [`WebDavTarget`]（真 reqwest HTTP）打本机靶端，凭据写**真实 OS 凭据库**，因此验证的是
/// 「传输层真的在说 HTTP 且真的带上了授权头」。靶端把每个请求记进 JSONL，可事后核对。
#[cfg(test)]
#[path = "sync_target_webdav_smoke_tests.rs"]
mod webdav_smoke;

#[cfg(test)]
#[path = "sync_target_w30_coverage_tests.rs"]
mod w30_coverage_tests;
