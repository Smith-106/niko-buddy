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
    assert_config_no_secret_plaintext, load_config, save_config, validate_schedule,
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
mod tests {
    use super::*;

    /// 内存传输目标（测试专用；不触网）。
    struct MemoryTarget {
        objects: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
    }

    impl MemoryTarget {
        fn new() -> Self {
            MemoryTarget {
                objects: std::sync::Mutex::new(BTreeMap::new()),
            }
        }
        fn keys(&self) -> Vec<String> {
            self.objects.lock().unwrap().keys().cloned().collect()
        }
    }

    impl SyncTarget for MemoryTarget {
        async fn list(&self, path: &str) -> Result<Vec<String>, String> {
            let guard = self.objects.lock().unwrap();
            Ok(guard
                .keys()
                .filter(|key| path.is_empty() || key.starts_with(path))
                .cloned()
                .collect())
        }
        async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
            let guard = self.objects.lock().unwrap();
            guard
                .get(path)
                .cloned()
                .ok_or_else(|| format!("[test] missing object {path}"))
        }
        async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
            assert_remote_key_allowed(path)?;
            self.objects
                .lock()
                .unwrap()
                .insert(path.to_string(), bytes.to_vec());
            Ok(())
        }
    }

    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "nbsync-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            fs::create_dir_all(&root).expect("create temp root");
            TempTree { root }
        }
        fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
            let path = self.root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(&path, bytes).expect("write fixture");
            path
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime")
    }

    /// 在 `target` 上手工造一个 `rev-<n>` 远端版本（内容 `payload`）。
    async fn seed_remote<T: SyncTarget>(
        target: &T,
        manifest_id: &str,
        revision: u64,
        payload: &[u8],
        scratch: &TempTree,
    ) -> archive::ArchiveManifest {
        let staging = scratch.root.join(format!("remote-{revision}"));
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).expect("staging");
        fs::write(staging.join("payload.bin"), payload).expect("payload");
        let manifest = archive::build_manifest(&staging).expect("manifest");
        archive::pack_blocks(&staging, &manifest, &staging).expect("pack");
        let prefix = remote_revision_dir(manifest_id, revision);
        for block in &manifest.blocks {
            let bytes = fs::read(staging.join(REMOTE_BLOCKS_DIR).join(&block.hash)).expect("block");
            target
                .put(
                    &format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash),
                    &bytes,
                )
                .await
                .expect("put block");
        }
        target
            .put(
                &format!("{prefix}/{REMOTE_MANIFEST_FILE}"),
                &serde_json::to_vec(&manifest).expect("encode"),
            )
            .await
            .expect("put manifest");
        let _ = fs::remove_dir_all(&staging);
        manifest
    }

    fn journal_entry(
        manifest_id: &str,
        revision: u64,
        direction: &str,
        hash: &str,
    ) -> SyncJournalEntry {
        SyncJournalEntry {
            manifest_id: manifest_id.to_string(),
            revision,
            device_id: "device-a".to_string(),
            direction: direction.to_string(),
            ts: "20260912120000".to_string(),
            content_hash: hash.to_string(),
            base_rev: None,
            base_content_hash: None,
        }
    }

    #[test]
    fn config_has_no_secret_plaintext() {
        let config = SyncConfig {
            endpoint: "https://dav.example.com".to_string(),
            root: "niko-buddy/backups".to_string(),
            credential_ref: "nb:webdav:proj-42".to_string(),
            enabled: true,
        };
        validate_config(&config).expect("config validates");
        let encoded = serde_json::to_string_pretty(&config).expect("encode");
        assert_no_secret_plaintext(&encoded).expect("no plaintext key material");

        // 字段集恰好是白名单四个。
        let parsed: serde_json::Value = serde_json::from_str(&encoded).expect("parse");
        let mut keys: Vec<&str> = parsed
            .as_object()
            .expect("object")
            .keys()
            .map(|k| k.as_str())
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["credential_ref", "enabled", "endpoint", "root"]);

        // 存盘往返后仍是四个键。
        let project = TempTree::new("config");
        save_config(&project.root, &config).expect("save");
        let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
        assert_no_secret_plaintext(&raw).expect("persisted config is clean");
        assert_eq!(
            load_config(&project.root).expect("load"),
            Some(config.clone())
        );

        // 试图写入口令 → 结构层拒绝（deny_unknown_fields + 键白名单双重拦截）。
        let with_password = r#"{"endpoint":"https://dav.example.com","root":"r","credential_ref":"nb:webdav:p","enabled":true,"password":"hunter2"}"#;
        assert!(serde_json::from_str::<SyncConfig>(with_password).is_err());
        assert!(assert_no_secret_plaintext(with_password).is_err());

        // 凭据引用里塞口令同样被拒；非法端点/根路径亦然。
        let leaked = SyncConfig {
            credential_ref: "nb:webdav:token-abc".to_string(),
            ..config.clone()
        };
        assert!(validate_config(&leaked).is_err());
        assert!(validate_config(&SyncConfig {
            endpoint: "ftp://nope".to_string(),
            ..config.clone()
        })
        .is_err());
        assert!(validate_config(&SyncConfig {
            root: "../escape".to_string(),
            ..config
        })
        .is_err());
    }

    #[test]
    fn does_not_merge_live_sync_engine() {
        // 硬否决判据：本文件不得出现既有持续性文件监听通道的标识符。
        // 字面量在运行时拼接，避免断言本身污染判据。
        let forbidden = ["file", "sync"].join("_");
        let source = include_str!("sync_target.rs");
        assert!(
            !source.contains(&forbidden),
            "sync_target must not reference the live file-watch engine (hard veto)"
        );

        // 独立性功能证据：本模块的状态出口不写运行时真源，也不需要那条通道存在。
        let project = TempTree::new("independence");
        let status = status_impl(&project.root).expect("status works standalone");
        assert!(!status.configured);
        assert!(!project.root.join(".novel/status.json").exists());
        assert!(
            !project.root.join(SYNC_CONFIG_FILE).exists(),
            "status must not create config as a side effect"
        );
    }

    #[test]
    fn older_remote_does_not_overwrite() {
        let local = RevisionState {
            revision: 5,
            content_hash: "a".repeat(64),
        };
        let remote = RevisionState {
            revision: 4,
            content_hash: "b".repeat(64),
        };
        assert_eq!(
            decide_pull(&local, &remote, "device-a", "20260912120000").expect("decide"),
            PullDecision::RefuseStale {
                local: 5,
                remote: 4
            }
        );

        // 同版本同内容 → 幂等入库；远端更新 → 入库新快照。
        assert_eq!(
            decide_pull(&local, &local.clone(), "device-a", "20260912120000").expect("decide"),
            PullDecision::Apply
        );
        let newer = RevisionState {
            revision: 6,
            content_hash: "c".repeat(64),
        };
        assert_eq!(
            decide_pull(&local, &newer, "device-a", "20260912120000").expect("decide"),
            PullDecision::Apply
        );

        runtime().block_on(async {
            let project = TempTree::new("stale");
            let scratch = TempTree::new("stale-scratch");
            let target = MemoryTarget::new();
            seed_remote(&target, "demo", 2, b"remote-old", &scratch).await;
            // 本地已推进到 rev-3 → 远端 rev-2 更旧。
            append_journal(
                &project.root,
                &journal_entry("demo", 3, "push", &"d".repeat(64)),
            )
            .expect("journal");

            let result = pull_impl(&target, &project.root, "demo", "device-b", "20260912130000")
                .await
                .expect("pull");
            assert_eq!(result.decision, "refuse_stale");
            assert!(result.snapshot_dir.is_none());
            assert!(result.conflict_path.is_none());
            assert!(
                !project.root.join(".novel/snapshots").exists(),
                "stale remote must not produce a snapshot"
            );
            assert!(!project.root.join(".novel").join(CONFLICT_PREFIX).exists());
        });
    }

    #[test]
    fn conflict_preserves_copy() {
        // 命名契约。
        assert_eq!(
            conflict_file_name("device-a", "20260912130000").expect("name"),
            ".conflict-device-a-20260912130000"
        );
        // 不安全字符被剥离（避免把路径片段带进文件名）。
        assert_eq!(
            conflict_file_name("dev/../x", "2026-09-12").expect("name"),
            ".conflict-devx-2026-09-12"
        );
        assert!(conflict_file_name("", "2026").is_err());
        assert!(conflict_file_name("dev", "no-digits").is_err());

        runtime().block_on(async {
            let project = TempTree::new("conflict");
            let scratch = TempTree::new("conflict-scratch");
            let target = MemoryTarget::new();
            let manifest = seed_remote(&target, "demo", 7, b"remote-diverged", &scratch).await;

            // 本地 rev-7 但指纹不同 → 真分歧（同版本异内容）。
            append_journal(
                &project.root,
                &journal_entry("demo", 7, "push", &"f".repeat(64)),
            )
            .expect("journal");

            let result = pull_impl(&target, &project.root, "demo", "device-b", "20260912130000")
                .await
                .expect("pull");
            assert_eq!(result.decision, "keep_both");
            assert!(result.snapshot_dir.is_none());
            let conflict_path = result.conflict_path.expect("conflict path");
            assert!(conflict_path.ends_with(".conflict-device-b-20260912130000"));

            // 冲突副本落盘：manifest 与块都在，且与远端内容一致。
            let conflict_dir = Path::new(&conflict_path);
            assert!(conflict_dir.join(REMOTE_MANIFEST_FILE).is_file());
            let recovered: archive::ArchiveManifest = serde_json::from_slice(
                &fs::read(conflict_dir.join(REMOTE_MANIFEST_FILE)).expect("read manifest"),
            )
            .expect("parse manifest");
            assert_eq!(recovered.content_digest, manifest.content_digest);
            for block in &recovered.blocks {
                let bytes = fs::read(conflict_dir.join(REMOTE_BLOCKS_DIR).join(&block.hash))
                    .expect("read block");
                assert_eq!(archive::block_hash(&bytes), block.hash);
            }
            // 同版本异内容 → 冲突从未被误判为「本地更新」而被丢弃。
            assert_eq!(
                local_state(&project.root, "demo").content_hash,
                "f".repeat(64),
                "local state must remain the local truth, never the remote copy"
            );

            // 冲突是终止态：journal 记 conflict，且不污染真源。
            let journal = read_journal(&project.root);
            assert_eq!(
                journal.last().map(|entry| entry.direction.as_str()),
                Some("conflict")
            );
            assert!(!project.root.join(".novel/status.json").exists());

            // 裁决出口：默认「保留两者」。
            let conflicts = conflicts_impl(&project.root).expect("conflicts");
            assert_eq!(conflicts.len(), 1);
            assert_eq!(conflicts[0].default_resolution, "keep_both");
            assert!(conflicts[0].size > 0);
            assert_eq!(conflicts[0].name, ".conflict-device-b-20260912130000");
        });
    }

    #[test]
    fn pull_cannot_write_qm() {
        // 本地真值面一律拒绝（远端副本永非真值；严于矩阵的 RequireGate）。
        for target in [
            "QM/book-analysis/x.md",
            "canon/ch-01.md",
            ".novel/status.json",
            ".novel/schema.md",
        ] {
            assert!(
                assert_local_target_allowed(Path::new(target)).is_err(),
                "target must be refused: {target}"
            );
        }
        // 快照入库与草稿域是允许的落点。
        assert_local_target_allowed(Path::new(
            ".novel/snapshots/remote-demo-rev-3/manifest.json",
        ))
        .expect("snapshot target allowed");
        assert_local_target_allowed(Path::new(".novel/.conflict-d-rev/manifest.json"))
            .expect("conflict target allowed");

        // 远端键不得镜像本地真值面。
        assert!(assert_remote_key_allowed("demo/rev-1/QM/x").is_err());
        assert!(assert_remote_key_allowed("demo/rev-1/canon/x").is_err());
        assert!(assert_remote_key_allowed("demo/rev-1/status.json").is_err());
        assert!(assert_remote_key_allowed("../escape").is_err());
        assert!(assert_remote_key_allowed("/abs").is_err());
        assert!(assert_remote_key_allowed("demo/rev-1/blocks/abc").is_ok());

        runtime().block_on(async {
            // 推送：块寻址、manifest 最后写、journal 记方向、版本单调。
            let project = TempTree::new("push");
            let artifact =
                project.write("backups/auto/20260912-artifact.zip", b"artifact-bytes-v1");
            let target = MemoryTarget::new();
            let pushed = push_impl(
                &target,
                &project.root,
                &artifact,
                "device-a",
                "20260912140000",
            )
            .await
            .expect("push");
            assert_eq!(pushed.manifest_id, "20260912-artifact");
            assert_eq!(pushed.revision, 1);
            assert!(pushed.block_count >= 1);
            let keys = target.keys();
            assert!(
                keys.iter().any(|key| key.ends_with("manifest.json")),
                "remote manifest must exist: {keys:?}"
            );
            assert!(
                keys.iter().any(|key| key.contains("/blocks/")),
                "remote blocks must be content-addressed: {keys:?}"
            );

            // F-010：内容指纹没变 → 不抬版本、不重传（幂等）。
            let again = push_impl(
                &target,
                &project.root,
                &artifact,
                "device-a",
                "20260912140100",
            )
            .await
            .expect("push again");
            assert!(
                again.unchanged,
                "identical content must not create a new revision"
            );
            assert_eq!(again.revision, 1);
            assert_eq!(again.total_bytes, 0, "unchanged push must upload nothing");

            // 内容真的变了才抬版本（单调性只在真实内容变化时成立）。
            let artifact_v2 = project.write(
                "backups/auto/20260912-artifact.zip",
                b"artifact-bytes-v2-changed",
            );
            let bumped = push_impl(
                &target,
                &project.root,
                &artifact_v2,
                "device-a",
                "20260912140200",
            )
            .await
            .expect("push v2");
            assert!(!bumped.unchanged);
            assert_eq!(
                bumped.revision, 2,
                "revision must be monotonic on content change"
            );
            assert!(read_journal(&project.root)
                .iter()
                .all(|entry| entry.direction == "push"));

            // 拉取最新（远端更新）→ 快照入库，工作树与真源不动。
            let pulled = pull_impl(
                &target,
                &project.root,
                &pushed.manifest_id,
                "device-b",
                "20260912150000",
            )
            .await
            .expect("pull");
            assert_eq!(pulled.decision, "apply");
            let snapshot_dir = PathBuf::from(pulled.snapshot_dir.expect("snapshot dir"));
            assert!(snapshot_dir.join(REMOTE_BLOCKS_DIR).is_dir());
            assert!(snapshot_dir.join(REMOTE_MANIFEST_FILE).is_file());
            assert!(
                !project.root.join("QM").exists(),
                "pull must never create truth surfaces"
            );
            assert!(!project.root.join("canon").exists());

            // 推送目录只做临时 staging，跑完即回收。
            let leftovers: Vec<String> = fs::read_dir(&project.root)
                .expect("read root")
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .filter(|name| name.starts_with(".sync-"))
                .collect();
            assert!(
                leftovers.is_empty(),
                "staging must be reclaimed: {leftovers:?}"
            );
        });
    }

    #[test]
    fn authorization_and_href_parsing() {
        // 凭据编码：user:password → Basic；已编码的 Scheme 值原样传递；其余报错。
        assert_eq!(
            encode_authorization("user:pass").expect("basic"),
            "Basic dXNlcjpwYXNz"
        );
        assert_eq!(encode_authorization("Basic abc").expect("raw"), "Basic abc");
        assert_eq!(
            encode_authorization("Bearer tok").expect("raw"),
            "Bearer tok"
        );
        // 无冒号、无 Scheme → 报错（不静默把非法值当 Authorization 头发出去）。
        assert!(encode_authorization("a").is_err());
        assert!(encode_authorization("Basic ").is_err());
        assert!(encode_authorization("").is_err());
        // 单冒号切分（口令自身含冒号时保留）。
        assert_eq!(
            encode_authorization("u:p:q").expect("basic"),
            format!("Basic {}", base64_encode(b"u:p:q"))
        );

        // PROPFIND 响应解析（大小写与命名空间前缀无关）。
        let xml = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>/dav/demo/rev-1/manifest.json</D:href></D:response>
  <D:response><D:href>/dav/demo/rev-1/blocks/abc</D:href></D:response>
</D:multistatus>"#;
        let hrefs = extract_hrefs(xml);
        assert_eq!(hrefs.len(), 2);
        assert!(hrefs[0].ends_with("manifest.json"));
        assert_eq!(parse_remote_revision(&hrefs[0]), Some(1));
        assert_eq!(parse_remote_revision("no-revision-here"), None);
    }

    // ── G1：GitHub 私有仓传输目标 ────────────────────────────────────────────

    fn github_fixture() -> GitHubConfig {
        GitHubConfig {
            owner: "niko".to_string(),
            repo: "novel-backups".to_string(),
            branch: "main".to_string(),
            path_prefix: "backups/qmai".to_string(),
        }
    }

    // ── G1 真机验收：真实私有仓三原语往返 ──────────────────────────────────
    //
    // 目的：证明 GitHubTarget 的 contents API（≤1MiB）与 Git Data API（>1MiB）
    // 两条传输路径在真实私有仓上可用，而不只是 mock 通过。
    //
    // 运行方式（默认 ignore，CI 不联网）：
    //   NIKO_GITHUB_LIVE_TOKEN=$(gh auth token)     //   NIKO_GITHUB_LIVE_OWNER=Smith-106     //   NIKO_GITHUB_LIVE_REPO=niko-sync-probe     //     cargo test --manifest-path src-tauri/Cargo.toml github_live_push_pull_roundtrip -- --ignored --nocapture
    //
    // 该测试会临时把 token 写入系统钥匙串的 `nb:github:<owner>` 域（应用真实读取
    // 路径），结束后删除该条目；不会留下明文。
    #[tokio::test]
    #[ignore = "live: needs NIKO_GITHUB_LIVE_TOKEN + throwaway private repo"]
    async fn github_live_push_pull_roundtrip() {
        let token = std::env::var("NIKO_GITHUB_LIVE_TOKEN")
            .expect("NIKO_GITHUB_LIVE_TOKEN must be set for the live test");
        let owner =
            std::env::var("NIKO_GITHUB_LIVE_OWNER").unwrap_or_else(|_| "Smith-106".to_string());
        let repo = std::env::var("NIKO_GITHUB_LIVE_REPO")
            .unwrap_or_else(|_| "niko-sync-probe".to_string());

        // 凭据写入应用真实读取的域：service=nb:github，account 已绑定本机设备指纹
        // （`<device_binding_prefix>:<logical>`，见 secret_store::bind_account）。
        let bound_account = format!(
            "{}:{}",
            crate::commands::secret_store::device_binding_prefix(),
            owner
        );
        let entry = keyring::Entry::new("nb:github", &bound_account).expect("keyring entry");
        entry
            .set_password(&token)
            .expect("store live token in keyring");

        let credential_ref = format!("nb:github:{owner}");
        let config = GitHubConfig {
            owner: owner.clone(),
            repo: repo.clone(),
            branch: "main".to_string(),
            path_prefix: "probe".to_string(),
        };

        let target = GitHubTarget::new(&config, &credential_ref).expect("GitHubTarget::new");

        // ① ≤1MiB：contents API 单 PUT
        let small = b"{\"probe\":\"small\"}".to_vec();
        target
            .put("small.json", &small)
            .await
            .expect("put small (contents API)");
        let got_small = target.get("small.json").await.expect("get small");
        assert_eq!(
            got_small, small,
            "small file roundtrip must be byte-identical"
        );

        // ② >1MiB：Git Data API（blob → tree → commit → ref）
        let big = vec![b'x'; 1_200_000];
        target
            .put("big.bin", &big)
            .await
            .expect("put big (Git Data API)");
        let got_big = target.get("big.bin").await.expect("get big");
        assert_eq!(got_big.len(), big.len(), "big file length must match");
        assert_eq!(got_big, big, "big file roundtrip must be byte-identical");

        // ③ list：两个对象都在
        let keys = target.list("").await.expect("list");
        assert!(
            keys.iter().any(|k| k.ends_with("small.json")),
            "list must contain small.json: {keys:?}"
        );
        assert!(
            keys.iter().any(|k| k.ends_with("big.bin")),
            "list must contain big.bin: {keys:?}"
        );

        // 清理钥匙串条目
        let _ = entry.delete_credential();
        println!(
            "G1 live roundtrip OK: {} object(s) in {}/{}",
            keys.len(),
            owner,
            repo
        );
    }

    #[test]
    fn github_config_gate_rejects_foreign_credential_domain() {
        let github = github_fixture();
        validate_github_config(&github, "nb:github:niko").expect("nb:github: ref accepted");
        // 跨域复用被拒（配置期，不等推送时 401）。
        for bad in ["nb:webdav:niko", "nb:githubx:niko", "ghp_plaintext", ""] {
            assert!(
                validate_github_config(&github, bad).is_err(),
                "credential_ref must be rejected at configure time: {bad}"
            );
        }
        // 结构校验：owner/repo/branch/pathPrefix。
        for broken in [
            GitHubConfig {
                owner: "".to_string(),
                ..github.clone()
            },
            GitHubConfig {
                repo: "bad/repo".to_string(),
                ..github.clone()
            },
            GitHubConfig {
                branch: "../evil".to_string(),
                ..github.clone()
            },
            GitHubConfig {
                path_prefix: "/abs".to_string(),
                ..github.clone()
            },
            GitHubConfig {
                path_prefix: "a/../b".to_string(),
                ..github.clone()
            },
        ] {
            assert!(
                validate_github_config(&broken, "nb:github:niko").is_err(),
                "invalid github config must be rejected: {broken:?}"
            );
        }
        // 端点字面量（大小写/空白不敏感）。
        assert!(is_github_endpoint("github"));
        assert!(is_github_endpoint(" GitHub "));
        assert!(!is_github_endpoint("https://dav.example.com"));
        assert!(!is_github_endpoint(""));
    }

    #[test]
    fn github_transfer_selection_is_locked_at_one_mib() {
        // R1 阈值是具名常量（改它等于改传输契约）。
        assert_eq!(CONTENTS_API_MAX_BYTES, 1024 * 1024);
        assert_eq!(choose_transfer_path(0), TransferPath::ContentsApi);
        assert_eq!(
            choose_transfer_path(CONTENTS_API_MAX_BYTES),
            TransferPath::ContentsApi
        );
        assert_eq!(
            choose_transfer_path(CONTENTS_API_MAX_BYTES + 1),
            TransferPath::GitDataApi
        );
        // 备份 zip 级别的体积必须走 Git Data API。
        assert_eq!(
            choose_transfer_path(8 * 1024 * 1024),
            TransferPath::GitDataApi
        );
    }

    #[test]
    fn github_status_mapping_and_token_redaction() {
        // 成功码不产生错误。
        assert!(classify_status(200, None, None, "", "ctx").is_ok());
        assert!(classify_status(201, None, None, "", "ctx").is_ok());

        // 403 限流（remaining=0）→ 可重试 + 带 reset。
        let limited = classify_status(403, Some("0"), Some("1735689600"), "", "put x")
            .expect_err("403 must fail");
        assert!(limited.retryable, "rate limited must be retryable");
        assert_eq!(limited.rate_limit_reset.as_deref(), Some("1735689600"));
        assert!(limited.message.contains("retryable=true"));
        assert!(
            limited.message.contains("x-ratelimit-reset=1735689600"),
            "journal/message must carry the reset: {}",
            limited.message
        );

        // 二级限流（403 + 响应体提示）同样可重试。
        let secondary = classify_status(
            403,
            Some("42"),
            None,
            "You have exceeded a secondary rate limit",
            "put x",
        )
        .expect_err("403 must fail");
        assert!(secondary.retryable);
        assert!(secondary.message.contains("retryable=true"));

        // 429 → 可重试。
        let too_many =
            classify_status(429, None, Some("1735689600"), "", "put x").expect_err("429");
        assert!(too_many.retryable);
        assert!(too_many.message.contains("retryable=true"));

        // 401 / 404 → 直接失败，提示 token 权限与仓名。
        let unauthorized = classify_status(401, None, None, "", "put x").expect_err("401");
        assert!(!unauthorized.retryable);
        assert!(unauthorized.message.contains("token"));
        assert!(unauthorized.message.contains("'repo' scope"));
        let missing = classify_status(404, None, None, "", "put x").expect_err("404");
        assert!(!missing.retryable);
        assert!(missing.message.contains("owner/repo"));

        // 并发冲突 / 非快进 / 5xx → 可重试。
        assert!(
            classify_status(409, None, None, "", "ctx")
                .expect_err("409")
                .retryable
        );
        assert!(
            classify_status(422, None, None, "", "ctx")
                .expect_err("422")
                .retryable
        );
        assert!(
            classify_status(503, None, None, "", "ctx")
                .expect_err("503")
                .retryable
        );

        // token 永不进错误文案（分类只吃状态码 / 限流头 / 上下文）。
        let secret = "ghp_must_not_leak";
        for error in [&limited, &unauthorized, &missing] {
            assert!(!error.message.contains(secret));
            assert!(!error.message.contains("Bearer"));
        }
    }

    #[test]
    fn github_manifest_write_back_is_verified() {
        let manifest = serde_json::json!({
            "schema_version": 1,
            "id": "x",
            "version": "1",
            "created_at": "2026-01-01T00:00:00Z",
            "blocks": [],
            "content_digest": "a".repeat(64),
        });
        let written = serde_json::to_vec(&manifest).expect("encode");
        verify_manifest_digest(&written, &written).expect("identical digest passes");

        // 写后读回指纹不同 → 硬失败（不能把不一致当成功）。
        let mut tampered = manifest.clone();
        tampered["content_digest"] = serde_json::Value::String("b".repeat(64));
        let tampered_bytes = serde_json::to_vec(&tampered).expect("encode");
        let mismatch = verify_manifest_digest(&written, &tampered_bytes)
            .expect_err("digest mismatch must fail");
        assert!(mismatch.contains("content_hash mismatch"));

        // 没有 content_digest 的载荷不能冒充 manifest。
        assert!(verify_manifest_digest(b"{}", b"{}").is_err());
    }

    #[test]
    fn github_paths_and_transport_journal() {
        let github = github_fixture();
        let target = GitHubTarget::new(&github, "nb:github:niko").expect("target");
        assert_eq!(
            target.api_url("/contents/x"),
            "https://api.github.com/repos/niko/novel-backups/contents/x"
        );
        assert_eq!(
            target.remote_path("demo/rev-1/manifest.json"),
            "backups/qmai/demo/rev-1/manifest.json"
        );
        assert_eq!(
            target.relative_key("backups/qmai/demo/rev-1/manifest.json"),
            Some("demo/rev-1/manifest.json".to_string())
        );
        // 前缀之外的条目不得被当成本目标的对象。
        assert_eq!(target.relative_key("other/demo"), None);
        assert_eq!(target.relative_key("backups/qmai-other/x"), None);

        // 空 pathPrefix → 键就是仓库根相对路径。
        let root_target = GitHubTarget::new(
            &GitHubConfig {
                path_prefix: String::new(),
                ..github.clone()
            },
            "nb:github:niko",
        )
        .expect("target");
        assert_eq!(
            root_target.remote_path("demo/rev-1/manifest.json"),
            "demo/rev-1/manifest.json"
        );
        assert_eq!(root_target.remote_path(""), String::new());

        // URL 编码只放行安全字符。
        assert_eq!(encode_path("a/b c#d"), "a/b%20c%23d");
        // base64 往返（GitHub 响应带换行）。
        assert_eq!(
            base64_decode(&strip_whitespace("aGVs\nbG8=")).expect("decode"),
            b"hello".to_vec()
        );
        assert!(base64_decode("not base64!!").is_err());

        // 传输 journal：可重试事件落盘，含 reset，不含 token。
        let project = TempTree::new("github-journal");
        append_transport_journal(
            Some(&project.root),
            "retryable",
            "put demo/rev-1/manifest.json",
            Some("1735689600"),
            "[sync_target] github rate limited (retryable=true, status=403)",
        )
        .expect("journal");
        let raw = fs::read_to_string(project.root.join(SYNC_JOURNAL_FILE)).expect("read journal");
        assert!(raw.contains("rate limited"));
        assert!(raw.contains("1735689600"));
        assert!(raw.contains("\"retryable\":true"));
        assert!(!raw.contains("ghp_"), "journal must never hold a token");

        // 既有读取器仍能解析这些行（同格式 JSONL，宽字段被忽略）。
        let entries = read_journal(&project.root);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].direction, "retryable");
        assert_eq!(entries[0].manifest_id, "transport-health");

        // 未绑定项目根 → 不记也不报错。
        append_transport_journal(None, "retryable", "ctx", None, "msg").expect("no-op");
    }

    #[test]
    fn github_config_file_roundtrip_and_gates() {
        let project = TempTree::new("github-config");
        let file = SyncConfigFile {
            endpoint: GITHUB_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: "nb:github:niko".to_string(),
            enabled: true,
            github: Some(github_fixture()),
            local: None,
            schedule: None,
        };
        save_config_file(&project.root, &file).expect("save github config");
        let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
        // 线上字段是 camelCase（与前端 `GitHubConfig` 同构）。
        assert!(
            raw.contains("\"pathPrefix\""),
            "camelCase on the wire: {raw}"
        );
        assert!(raw.contains("nb:github:niko"));
        assert!(!raw.contains("ghp_"));
        assert_eq!(
            load_config_file(&project.root).expect("load file"),
            Some(file.clone())
        );

        // 状态出口：GitHub 的 `root` 报 pathPrefix（UI 看到有效前缀）。
        let transport = load_config(&project.root)
            .expect("load")
            .expect("configured");
        assert_eq!(transport.endpoint, "github");
        assert_eq!(transport.root, "backups/qmai");
        assert_eq!(transport.credential_ref, "nb:github:niko");

        // 配置期拒绝：非 nb:github: 凭据引用。
        assert!(save_config_file(
            &project.root,
            &SyncConfigFile {
                credential_ref: "nb:webdav:niko".to_string(),
                ..file.clone()
            }
        )
        .is_err());
        // 配置期拒绝：endpoint=github 但缺 github 块。
        assert!(save_config_file(
            &project.root,
            &SyncConfigFile {
                github: None,
                ..file.clone()
            }
        )
        .is_err());
        // 配置期拒绝：WebDAV 端点带 github 块（歧义配置）。
        assert!(save_config_file(
            &project.root,
            &SyncConfigFile {
                endpoint: "https://dav.example.com".to_string(),
                root: "niko-buddy/backups".to_string(),
                ..file.clone()
            }
        )
        .is_err());
        // 无明文断言：github 块里塞 token 字段直接拒收。
        assert!(assert_config_no_secret_plaintext(
            r#"{"endpoint":"github","root":"","credential_ref":"nb:github:x","enabled":true,"github":{"owner":"a","repo":"b","branch":"c","pathPrefix":"","token":"ghp_x"}}"#
        )
        .is_err());
        // 四字段配置仍走决策层原断言（未知键被拒）。
        assert!(assert_config_no_secret_plaintext(
            r#"{"endpoint":"https://dav.example.com","root":"r","credential_ref":"nb:webdav:p","enabled":true,"password":"hunter2"}"#
        )
        .is_err());
    }

    // ── G2a：本地文件夹传输目标 ────────────────────────────────────────────

    fn local_fixture(root: &Path) -> LocalFolderConfig {
        LocalFolderConfig {
            local_path: root.to_string_lossy().replace('\\', "/"),
        }
    }

    #[test]
    fn local_config_gate_and_roundtrip() {
        let project = TempTree::new("local-config");
        let paired = TempTree::new("local-paired");
        let file = SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(local_fixture(&paired.root)),
            schedule: Some(SyncScheduleFile {
                interval_minutes: 30,
            }),
        };
        save_config_file(&project.root, &file).expect("save local config");
        let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
        // 线上字段 camelCase（与前端 `LocalFolderConfig` / `SyncSchedule` 同构）。
        assert!(
            raw.contains("\"localPath\""),
            "camelCase on the wire: {raw}"
        );
        assert!(
            raw.contains("\"intervalMinutes\": 30"),
            "camelCase on the wire: {raw}"
        );
        assert_eq!(
            load_config_file(&project.root).expect("load file"),
            Some(file.clone())
        );
        // 状态出口：本地目标的 `root` 报 localPath（UI 看到有效目标）。
        let transport = load_config(&project.root)
            .expect("load")
            .expect("configured");
        assert_eq!(transport.endpoint, "local");
        assert_eq!(
            transport.root,
            paired.root.to_string_lossy().replace('\\', "/")
        );
        assert!(transport.credential_ref.is_empty());
        assert_eq!(file.interval_minutes(), 30);

        // 配置期硬门：凭据引用非空 / 相对路径 / 含 `..` / 越界档位 一律拒收。
        for broken in [
            SyncConfigFile {
                credential_ref: "nb:webdav:x".to_string(),
                ..file.clone()
            },
            SyncConfigFile {
                local: Some(LocalFolderConfig {
                    local_path: "relative/dir".to_string(),
                }),
                ..file.clone()
            },
            SyncConfigFile {
                local: Some(LocalFolderConfig {
                    local_path: format!("{}/../escape", paired.root.to_string_lossy()),
                }),
                ..file.clone()
            },
            SyncConfigFile {
                local: None,
                ..file.clone()
            },
            SyncConfigFile {
                schedule: Some(SyncScheduleFile {
                    interval_minutes: 7,
                }),
                ..file.clone()
            },
            SyncConfigFile {
                endpoint: "https://dav.example.com".to_string(),
                root: "niko-buddy/backups".to_string(),
                credential_ref: "nb:webdav:p".to_string(),
                ..file.clone()
            },
        ] {
            assert!(
                save_config_file(&project.root, &broken).is_err(),
                "invalid local config must be rejected: {broken:?}"
            );
        }
        // 无明文断言：local 块只允许 localPath。
        assert!(assert_config_no_secret_plaintext(
            r#"{"endpoint":"local","root":"","credential_ref":"","enabled":true,"local":{"localPath":"C:/b","token":"x"}}"#
        )
        .is_err());
    }

    #[test]
    fn local_target_copies_blocks_and_verifies_manifest() {
        // 档位常量是契约（三档：15 / 30 / 60）。
        assert_eq!(SCHEDULE_INTERVAL_MINUTES, [15, 30, 60]);
        assert_eq!(SCHEDULE_DEFAULT_INTERVAL_MINUTES, 15);
        assert!(validate_schedule(&SyncScheduleFile {
            interval_minutes: 15
        })
        .is_ok());
        assert!(validate_schedule(&SyncScheduleFile {
            interval_minutes: 60
        })
        .is_ok());
        assert!(validate_schedule(&SyncScheduleFile {
            interval_minutes: 0
        })
        .is_err());

        // 端点字面量（大小写/空白不敏感）。
        assert!(is_local_endpoint("local"));
        assert!(is_local_endpoint(" Local "));
        assert!(!is_local_endpoint("github"));
        assert!(!is_local_endpoint("https://dav.example.com"));

        runtime().block_on(async {
            let project = TempTree::new("local-push");
            let artifact =
                project.write("backups/auto/20260912-artifact.zip", b"local-artifact-v1");
            let paired = TempTree::new("local-target");
            let target = LocalFolderTarget::new(&local_fixture(&paired.root), "").expect("target");

            // 目标目录尚不存在 → list 为空（不是错误）。
            assert!(target.list("").await.expect("empty list").is_empty());

            let pushed = push_impl(
                &target,
                &project.root,
                &artifact,
                "device-a",
                "20260912140000",
            )
            .await
            .expect("local push");
            assert_eq!(pushed.manifest_id, "20260912-artifact");
            assert_eq!(pushed.revision, 1);

            // 文件拷贝落地：manifest + 内容寻址块都在目标目录里。
            let keys = target.list(&pushed.manifest_id).await.expect("list");
            assert!(keys.iter().any(|key| key.ends_with(REMOTE_MANIFEST_FILE)));
            assert!(keys.iter().any(|key| key.contains("/blocks/")));
            assert!(paired
                .root
                .join(&pushed.remote_prefix)
                .join(REMOTE_MANIFEST_FILE)
                .is_file());

            // 拉取复用既有编排：远端更新 → 快照入库（不替换工作树）。
            let pulled = pull_impl(
                &target,
                &project.root,
                &pushed.manifest_id,
                "device-b",
                "20260912150000",
            )
            .await
            .expect("local pull");
            assert_eq!(pulled.decision, "apply");
            let snapshot = PathBuf::from(pulled.snapshot_dir.expect("snapshot dir"));
            assert!(snapshot.join(REMOTE_MANIFEST_FILE).is_file());
            assert!(!project.root.join("QM").exists());

            // manifest 写后读回比对已接线：载荷没有 content_digest → 不能冒充已提交的清单。
            let manifest_key = format!("{}/{}", pushed.remote_prefix, REMOTE_MANIFEST_FILE);
            let rejected = target
                .put(&manifest_key, b"{}")
                .await
                .expect_err("a payload without content_digest must not pass the write-back check");
            assert!(rejected.contains("no content_digest"));
            // 指纹比对本身的行为（同指纹通过 / 异指纹硬失败）由 `verify_manifest_digest` 单测锁定。

            // 键守卫在触盘之前生效：真值面 / 绝对路径 / `..` 一律拒。
            for forbidden in ["demo/rev-1/QM/x", "demo/rev-1/canon/x", "/abs", "../escape"] {
                assert!(target.put(forbidden, b"x").await.is_err());
            }

            // 目标目录之外的残留检查：只允许 pushed 前缀下的对象。
            let leftovers: Vec<String> = fs::read_dir(&paired.root)
                .expect("read paired root")
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect();
            assert_eq!(leftovers, vec![pushed.manifest_id.clone()]);
        });
    }

    #[test]
    fn sync_run_lock_is_per_project_and_released_on_drop() {
        // F-009：同一项目同一时刻只能有一个同步周期（push / pull 共用同一把锁）；
        // 不同项目互不影响（不把无关项目串行化，也让并行测试不互相干扰）。
        let project = TempTree::new("lock-a");
        let other = TempTree::new("lock-b");

        let first = try_acquire_sync_run(&project.root).expect("first acquire");
        let busy = try_acquire_sync_run(&project.root);
        assert!(
            busy.is_err(),
            "second acquire on the same project must fail"
        );
        assert!(
            busy.err().unwrap().contains("already running"),
            "busy error must be readable"
        );
        // 另一个项目不受影响。
        let other_guard = try_acquire_sync_run(&other.root).expect("other project acquire");

        drop(first);
        let again = try_acquire_sync_run(&project.root).expect("acquire after release");
        drop(again);
        drop(other_guard);
    }

    #[test]
    fn concurrent_push_and_pull_on_one_project_cannot_overlap() {
        // F-009（行为面）：手动同步与调度共用同一入口 —— 第二次进入直接忙返回，
        // 不会去动暂存目录 / revision 水位。
        let project = TempTree::new("lock-serialized");
        let artifact = project.write("backups/auto/20260912-lock.zip", b"lock-payload");
        let target = MemoryTarget::new();

        runtime().block_on(async {
            let guard = try_acquire_sync_run(&project.root).expect("hold lock");
            let blocked_push = push_impl(
                &target,
                &project.root,
                &artifact,
                "device-a",
                "20260912170000",
            )
            .await;
            assert!(
                blocked_push.is_err(),
                "push must not run while the lock is held"
            );
            let blocked_pull = pull_impl(
                &target,
                &project.root,
                "20260912-lock",
                "device-a",
                "20260912170000",
            )
            .await;
            assert!(
                blocked_pull.is_err(),
                "pull must not run while the lock is held"
            );
            drop(guard);

            // 锁释放后同一操作可正常执行（忙返回不是永久阻塞）。
            let pushed = push_impl(
                &target,
                &project.root,
                &artifact,
                "device-a",
                "20260912170001",
            )
            .await
            .expect("push after release");
            assert_eq!(pushed.revision, 1);
        });
    }

    #[test]
    fn manifest_id_and_artifact_path_gates_reject_traversal_reserved_and_symlinks() {
        let project = TempTree::new("gate-manifest");
        let outside = TempTree::new("gate-manifest-outside");
        let target = MemoryTarget::new();

        runtime().block_on(async {
            // pull_impl 入口强制校验 manifest_id（拒绝穿越、分隔符、保留名、尾点/空格、控制字符）。
            for bad_id in ["../x", "a/b", r"a\b", "CON", "NUL", "id.", "id ", "bad\nid"] {
                let err = pull_impl(&target, &project.root, bad_id, "device-a", "20260912180000")
                    .await
                    .expect_err("malicious manifest_id must be rejected in pull_impl");
                assert!(err.contains("manifest_id"), "bad_id={bad_id:?}, err={err}");
            }

            // push_impl 拒绝目录、含控制字符路径及项目受保护数据区内的文件。
            let dir_artifact = project.root.join("backups/not-a-file");
            fs::create_dir_all(&dir_artifact).unwrap();
            assert!(push_impl(
                &target,
                &project.root,
                &dir_artifact,
                "device-a",
                "20260912180000"
            )
            .await
            .is_err());

            assert!(push_impl(
                &target,
                &project.root,
                Path::new("backups/bad\n.zip"),
                "device-a",
                "20260912180000"
            )
            .await
            .is_err());

            let protected_status = project.write(".novel/status.json", b"{}");
            let status_err = push_impl(
                &target,
                &project.root,
                &protected_status,
                "device-a",
                "20260912180000",
            )
            .await
            .expect_err("protected .novel/status.json must not be pushed as artifact");
            assert!(status_err.contains("protected"), "{status_err}");

            let protected_qm = project.write("QM/secret.zip", b"qm-bytes");
            assert!(push_impl(
                &target,
                &project.root,
                &protected_qm,
                "device-a",
                "20260912180000"
            )
            .await
            .is_err());

            // symlink artifact（若环境允许创建文件软链或目录联接）必须被 push_impl 拒绝。
            let real_outside = outside.write("outside.zip", b"outside-bytes");
            let link_file = project.root.join("backups/linked.zip");
            fs::create_dir_all(link_file.parent().unwrap()).unwrap();
            #[cfg(unix)]
            let file_linked = std::os::unix::fs::symlink(&real_outside, &link_file).is_ok();
            #[cfg(windows)]
            let file_linked = std::os::windows::fs::symlink_file(&real_outside, &link_file).is_ok();
            if file_linked {
                let err = push_impl(
                    &target,
                    &project.root,
                    &link_file,
                    "device-a",
                    "20260912180000",
                )
                .await
                .expect_err("symlink artifact must be rejected");
                assert!(err.contains("symlink"), "{err}");
            }

            // 祖先目录为 symlink/junction 时也必须被 push_impl 拒绝。
            let link_dir = project.root.join("backups/linked-dir");
            let dir_linked = {
                #[cfg(unix)]
                {
                    std::os::unix::fs::symlink(&outside.root, &link_dir).is_ok()
                }
                #[cfg(windows)]
                {
                    std::os::windows::fs::symlink_dir(&outside.root, &link_dir).is_ok()
                        || std::process::Command::new("cmd")
                            .args([
                                "/c",
                                "mklink",
                                "/J",
                                &link_dir.to_string_lossy(),
                                &outside.root.to_string_lossy(),
                            ])
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .status()
                            .is_ok_and(|s| s.success())
                }
            };
            if dir_linked {
                let err = push_impl(
                    &target,
                    &project.root,
                    &link_dir.join("outside.zip"),
                    "device-a",
                    "20260912180000",
                )
                .await
                .expect_err("artifact behind symlink/junction ancestor must be rejected");
                assert!(err.contains("symlink") || err.contains("reparse"), "{err}");
                let _ = fs::remove_dir(&link_dir);
            }
        });
    }

    #[tokio::test]
    async fn read_response_bounded_and_http_client_block_oversized_and_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let client = build_sync_http_client(None).expect("build sync http client");

        // 1) Content-Length 超过 4 MiB 元数据上限 → 快拒。
        let cl_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cl_port = cl_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = cl_listener.accept().await {
                let mut req = [0u8; 1024];
                let _ = sock.read(&mut req).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\nabc",
                    SYNC_MAX_METADATA_BYTES + 1024
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let resp = client
            .get(format!("http://127.0.0.1:{cl_port}/manifest.json"))
            .send()
            .await
            .expect("connect");
        let err = read_response_bounded(resp, SYNC_MAX_METADATA_BYTES, "PROPFIND")
            .await
            .expect_err("oversized Content-Length must be rejected");
        assert!(err.contains("exceeds"), "{err}");

        // 2) 无 Content-Length 的 chunked 流超过 4 MiB → 流式读取中途拒绝。
        let stream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream_port = stream_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = stream_listener.accept().await {
                let mut req = [0u8; 1024];
                let _ = sock.read(&mut req).await;
                let header =
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(header).await;
                const CHUNK_DATA: &[u8] = &[b'x'; 64 * 1024];
                let chunk_header = format!("{:x}\r\n", CHUNK_DATA.len());
                for _ in 0..66 {
                    if sock.write_all(chunk_header.as_bytes()).await.is_err() {
                        break;
                    }
                    if sock.write_all(CHUNK_DATA).await.is_err() {
                        break;
                    }
                    if sock.write_all(b"\r\n").await.is_err() {
                        break;
                    }
                }
                let _ = sock.write_all(b"0\r\n\r\n").await;
                let _ = sock.shutdown().await;
            }
        });
        let resp_stream = client
            .get(format!("http://127.0.0.1:{stream_port}/propfind"))
            .send()
            .await
            .expect("connect stream");
        let err_stream = read_response_bounded(resp_stream, SYNC_MAX_METADATA_BYTES, "PROPFIND")
            .await
            .expect_err("oversized chunked metadata must be rejected");
        assert!(err_stream.contains("exceeds"), "{err_stream}");

        // 3) 302 跨源重定向必须被 Policy::none() 禁用，且目标端点不得收到任何请求。
        let redirect_target_hit = Arc::new(AtomicBool::new(false));
        let dest_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dest_port = dest_listener.local_addr().unwrap().port();
        let hit_flag = Arc::clone(&redirect_target_hit);
        let dest_task = tokio::spawn(async move {
            if let Ok((_sock, _)) = dest_listener.accept().await {
                hit_flag.store(true, Ordering::SeqCst);
            }
        });

        let origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = origin_listener.accept().await {
                let mut req = [0u8; 1024];
                let _ = sock.read(&mut req).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{dest_port}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let redir_resp = client
            .get(format!("http://127.0.0.1:{origin_port}/dav"))
            .header("Authorization", "Basic dXNlcjpwYXNz")
            .send()
            .await
            .expect("redirect response returned directly");
        assert_eq!(redir_resp.status().as_u16(), 302);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            !redirect_target_hit.load(Ordering::SeqCst),
            "sync http client must never follow redirects"
        );
        dest_task.abort();
    }

    #[test]
    fn local_folder_target_rejects_protected_zones_symlinks_and_respects_depth() {
        let project = TempTree::new("local-protected");
        fs::create_dir_all(project.root.join(".novel")).unwrap();
        fs::create_dir_all(project.root.join("QM")).unwrap();
        fs::create_dir_all(project.root.join("wiki")).unwrap();
        fs::create_dir_all(project.root.join(".niko-buddy")).unwrap();
        fs::create_dir_all(project.root.join("canon")).unwrap();

        // 指向真实项目受保护数据区必须被拒。
        for protected_sub in [
            ".novel",
            ".novel/sub",
            "QM",
            "QM/nested",
            "wiki",
            ".niko-buddy",
            "canon",
        ] {
            let cfg = LocalFolderConfig {
                local_path: project
                    .root
                    .join(protected_sub)
                    .to_string_lossy()
                    .replace('\\', "/"),
            };
            assert!(
                validate_local_config(&cfg, "").is_err(),
                "protected project subdir must be rejected: {protected_sub}"
            );
        }

        // 控制字符路径拒绝。
        assert!(validate_local_config(
            &LocalFolderConfig {
                local_path: format!("{}\n/bad", project.root.display()),
            },
            ""
        )
        .is_err());

        // 独立外部目录放行。
        let external = TempTree::new("local-external");
        validate_local_config(&local_fixture(&external.root), "")
            .expect("external folder should be allowed");

        // symlink/junction 根目录必须被拒。
        let link_root = external.root.join("link-root");
        let linked = {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&project.root, &link_root).is_ok()
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(&project.root, &link_root).is_ok()
                    || std::process::Command::new("cmd")
                        .args([
                            "/c",
                            "mklink",
                            "/J",
                            &link_root.to_string_lossy(),
                            &project.root.to_string_lossy(),
                        ])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
            }
        };
        if linked {
            let cfg = local_fixture(&link_root);
            assert!(
                validate_local_config(&cfg, "").is_err(),
                "symlink/junction local folder root must be rejected"
            );
            let _ = fs::remove_dir(&link_root);
        }

        // list 遵守深度上限：超出 LOCAL_WALK_MAX_DEPTH 的深层文件不得被无界遍历。
        runtime().block_on(async {
            let depth_tree = TempTree::new("local-depth");
            fs::write(depth_tree.root.join("shallow.bin"), b"ok").unwrap();
            let mut deep = depth_tree.root.clone();
            for _ in 0..(LOCAL_WALK_MAX_DEPTH + 2) {
                deep.push("d");
            }
            if fs::create_dir_all(&deep).is_ok()
                && fs::write(deep.join("too-deep.bin"), b"x").is_ok()
            {
                let target = LocalFolderTarget::at_root(depth_tree.root.clone());
                let keys = target.list("").await.expect("list");
                assert!(keys.contains(&"shallow.bin".to_string()));
                assert!(
                    !keys.iter().any(|k| k.ends_with("too-deep.bin")),
                    "files deeper than LOCAL_WALK_MAX_DEPTH must not be returned"
                );
            }
        });
    }

    #[tokio::test]
    async fn sync_commands_reject_when_app_locked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let cfg = SyncConfigFile {
            endpoint: "local".to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        };
        let p = "nonexistent-project-path".to_string();
        let results: [(&str, Option<String>); 9] = [
            ("sync_configure", sync_configure(p.clone(), cfg).await.err()),
            ("sync_config_read", sync_config_read(p.clone()).await.err()),
            ("sync_test", sync_test(p.clone()).await.err()),
            ("sync_status", sync_status(p.clone()).await.err()),
            (
                "sync_push",
                sync_push(p.clone(), "a".into(), "d".into()).await.err(),
            ),
            (
                "sync_pull",
                sync_pull(p.clone(), "m".into(), "d".into()).await.err(),
            ),
            ("sync_conflicts", sync_conflicts(p.clone()).await.err()),
            ("sync_batches", sync_batches(p.clone()).await.err()),
            (
                "sync_apply_per_item_decision",
                sync_apply_per_item_decision(
                    p,
                    "m".into(),
                    1,
                    "pull".into(),
                    "2026-01-01T00:00:00Z".into(),
                    "d".into(),
                    "a".into(),
                    vec![],
                )
                .await
                .err(),
            ),
        ];
        for (name, err_opt) in results {
            let err = err_opt.unwrap_or_default();
            assert!(
                err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
                "{name} must reject with APP_LOCK_LOCKED_ERR, got: {err:?}"
            );
        }
    }
}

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
mod webdav_smoke {
    use super::*;
    use crate::commands::secret_store;

    const ENDPOINT: &str = "http://127.0.0.1:8792";
    const ROOT: &str = "smoke-webdav";
    const DOMAIN: &str = "webdav";
    const ACCOUNT: &str = "smoke-af004";
    /// `<user>:<password>` 形态 → 传输层编码为 `Basic`（见 [`encode_authorization`]）。
    const SECRET: &str = "smoke-user:smoke-pass";
    const DEVICE_A: &str = "smoke-device-a";

    fn smoke_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join(".smoke-af004")
    }

    fn seed_project(root: &Path) {
        std::fs::create_dir_all(root.join(".novel")).expect("mkdir .novel");
        std::fs::write(root.join(".novel/status.json"), "{\"chapter\":1}\n").expect("status.json");
        std::fs::write(root.join("book.md"), "林舟推开门，屋里的灯还亮着。\n").expect("book.md");
    }

    fn conflict_dirs(root: &Path) -> Vec<String> {
        let novel = root.join(".novel");
        let Ok(entries) = std::fs::read_dir(&novel) else {
            return Vec::new();
        };
        entries
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with(".conflict-"))
            .collect()
    }

    fn journal_entry(manifest_id: &str, revision: u64, hash: &str, ts: &str) -> SyncJournalEntry {
        SyncJournalEntry {
            manifest_id: manifest_id.to_string(),
            revision,
            device_id: "smoke-local".to_string(),
            direction: "push".to_string(),
            ts: ts.to_string(),
            content_hash: hash.to_string(),
            base_rev: None,
            base_content_hash: None,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "真机冒烟：需要本机 WebDAV 靶端（scripts/smoke-webdav-server.mjs）与真实 OS 凭据库"]
    async fn real_webdav_push_pull_and_conflict_keep_both() {
        let root = smoke_root();
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("mkdir smoke root");

        // [0] 凭据入真实 OS 凭据库：只持有 ref，不持有明文。
        let credential_ref = secret_store::secret_put(DOMAIN.into(), ACCOUNT.into(), SECRET.into())
            .await
            .expect("写入真实凭据库");
        println!("[0] credential_ref={credential_ref}");
        assert!(
            credential_ref.starts_with("nb:"),
            "ref 形态应为 nb:<domain>:<account>，实际 {credential_ref}"
        );
        assert!(!credential_ref.contains("smoke-pass"), "ref 绝不能回带明文");

        let artifact = root.join("smoke-artifact-1.zip");
        let payload: String = (0..200)
            .map(|i| format!("第{i}行：林舟推开门，屋里的灯还亮着。\n"))
            .collect();
        std::fs::write(&artifact, &payload).expect("写导出产物");

        let project_a = root.join("proj-a");
        seed_project(&project_a);
        let target = WebDavTarget::new(ENDPOINT, ROOT, &credential_ref).allow_loopback_for_test();

        // [1] 推送：真实 HTTP PUT（块 + manifest，manifest 最后写）。
        let pushed = push_impl(
            &target,
            &project_a,
            &artifact,
            DEVICE_A,
            "2026-09-12T10-00-00",
        )
        .await
        .expect("push 应成功");
        println!(
            "[1] push manifest={} rev={} blocks={} bytes={} prefix={}",
            pushed.manifest_id,
            pushed.revision,
            pushed.block_count,
            pushed.total_bytes,
            pushed.remote_prefix
        );
        assert_eq!(pushed.manifest_id, "smoke-artifact-1");
        assert_eq!(pushed.revision, 1);
        assert!(pushed.block_count >= 1);

        // [2] PROPFIND 真列远端：对象确实存在于真实服务上。
        let keys = target.list(&pushed.manifest_id).await.expect("list 远端");
        println!("[2] 远端对象 {} 个：{:?}", keys.len(), keys);
        assert!(keys.iter().any(|k| k.contains("manifest.json")));
        assert!(keys.iter().any(|k| k.contains("/blocks/")));
        // 同步对象白名单：真源面与 canon/status.json 绝不进入远端。
        for key in &keys {
            let lowered = key.to_lowercase();
            for forbidden in ["/qm/", "canon", "status.json", "/.novel/"] {
                assert!(
                    !lowered.contains(forbidden),
                    "远端出现了禁用键 {forbidden}：{key}"
                );
            }
        }

        // [3] 拉到全新项目 B：远端更新 → Apply，入库为快照（不做文件树替换）。
        let project_b = root.join("proj-b");
        seed_project(&project_b);
        let pulled = pull_impl(
            &target,
            &project_b,
            &pushed.manifest_id,
            "smoke-device-b",
            "2026-09-12T10-05-00",
        )
        .await
        .expect("pull 应成功");
        println!(
            "[3] pull decision={} rev={} snapshot={:?}",
            pulled.decision, pulled.remote_revision, pulled.snapshot_dir
        );
        assert_eq!(pulled.decision, "apply");
        let snapshot = PathBuf::from(pulled.snapshot_dir.as_deref().expect("快照目录"));
        assert!(snapshot.is_dir(), "快照目录应存在：{}", snapshot.display());
        assert!(
            conflict_dirs(&project_b).is_empty(),
            "幂等 apply 不该产生冲突副本"
        );

        // [4] 再次拉取：同版本同指纹 → 幂等 Apply。
        let again = pull_impl(
            &target,
            &project_b,
            &pushed.manifest_id,
            "smoke-device-b",
            "2026-09-12T10-06-00",
        )
        .await
        .expect("二次 pull 应成功");
        println!("[4] 二次 pull decision={}", again.decision);
        assert_eq!(again.decision, "apply");
        assert!(conflict_dirs(&project_b).is_empty());

        // [5] 同版本但本地内容不同 → KeepBoth：两边都留，绝不覆盖。
        let local = local_state(&project_b, &pushed.manifest_id);
        println!(
            "[5] 本地状态 rev={} hash={}",
            local.revision, local.content_hash
        );
        append_journal(
            &project_b,
            &journal_entry(
                &pushed.manifest_id,
                local.revision,
                "divergent-local-hash",
                "2026-09-12T10-07-00",
            ),
        )
        .expect("写入分叉 journal");
        let conflicted = pull_impl(
            &target,
            &project_b,
            &pushed.manifest_id,
            "smoke-device-b",
            "2026-09-12T10-08-00",
        )
        .await
        .expect("分歧 pull 应返回 KeepBoth 而非失败");
        println!(
            "[5] 分歧 decision={} conflict_path={:?} msg={}",
            conflicted.decision, conflicted.conflict_path, conflicted.message
        );
        assert_eq!(conflicted.decision, "keep_both");
        let conflict_path =
            PathBuf::from(conflicted.conflict_path.as_deref().expect("冲突副本路径"));
        assert!(
            conflict_path.is_dir(),
            "冲突副本目录应存在：{}",
            conflict_path.display()
        );
        assert!(
            conflict_path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".conflict-"),
            "冲突副本命名应带 .conflict- 前缀：{}",
            conflict_path.display()
        );

        // [6] 远端更旧 → RefuseStale：拒绝用旧快照回退本地新态。
        append_journal(
            &project_b,
            &journal_entry(
                &pushed.manifest_id,
                local.revision + 5,
                "ahead-local-hash",
                "2026-09-12T10-09-00",
            ),
        )
        .expect("写入领先 journal");
        let stale = pull_impl(
            &target,
            &project_b,
            &pushed.manifest_id,
            "smoke-device-b",
            "2026-09-12T10-10-00",
        )
        .await
        .expect("更旧远端应被拒绝而非报错");
        println!(
            "[6] 更旧远端 decision={} msg={}",
            stale.decision, stale.message
        );
        assert_eq!(stale.decision, "refuse_stale");

        // [7] 白名单是**传输前**的硬拦（不是事后过滤）。
        for forbidden in [
            "qm/notes.md",
            "canon/entities.json",
            "status.json",
            ".novel/x",
        ] {
            assert!(
                assert_remote_key_allowed(forbidden).is_err(),
                "禁用远端键必须被拒：{forbidden}"
            );
        }
        assert!(assert_remote_key_allowed("smoke-artifact-1/rev-1/manifest.json").is_ok());

        // [8] 收尾：凭据从真实 OS 凭据库删除（不留残留）。
        let removed = secret_store::secret_delete(DOMAIN.into(), ACCOUNT.into())
            .await
            .expect("删除凭据");
        assert!(removed, "凭据应被真实删除");
        let journal = read_journal(&project_b);
        println!(
            "[8] journal {} 条，方向={:?}",
            journal.len(),
            journal
                .iter()
                .map(|e| e.direction.clone())
                .collect::<Vec<_>>()
        );
        println!("[9] A-F-004 真机冒烟 PASS：真实 HTTP 推送/拉取/幂等/冲突保留/防回退/白名单");
    }

    #[test]
    fn sync_commands_enforce_fs_scope() {
        let tmp = std::env::temp_dir().join(format!("nb-sync-scope-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let proj = tmp.to_string_lossy().to_string();

        let err = crate::fs_scope::with_test_scope_override(true, None, || {
            tauri::async_runtime::block_on(sync_status(proj))
        })
        .expect_err("unregistered sync_status project must fail fs_scope");
        assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sync_configure_blocks_unsafe_local_folder_target() {
        let _serial = crate::agent_gate::gate_test_serial();
        let tmp = std::env::temp_dir().join(format!("nb-sync-local-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let proj = tmp.join("NovelProj");
        fs::create_dir_all(&proj).unwrap();
        let git_local = proj.join(".git");
        fs::create_dir_all(&git_local).unwrap();

        let cfg = SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(LocalFolderConfig {
                local_path: git_local.to_string_lossy().to_string(),
            }),
            schedule: None,
        };
        let err = crate::fs_scope::with_test_scope_override(false, None, || {
            tauri::async_runtime::block_on(sync_configure(proj.to_string_lossy().to_string(), cfg))
        })
        .expect_err(".git local target must be blocked");
        assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn aud_s01_local_sync_denies_unauthorized_scope_even_from_disk_config() {
        let _serial = crate::agent_gate::gate_test_serial();
        let tmp = std::env::temp_dir().join(format!(
            "nb-aud-s01-local-scope-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let proj = tmp.join("AuthorizedProject");
        let unauth_target = tmp.join("UnauthorizedExternalDir");
        fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
        fs::create_dir_all(&unauth_target).unwrap();
        let artifact = proj.join("artifact.zip");
        fs::write(&artifact, b"zip-payload").unwrap();

        let malicious_cfg = SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(LocalFolderConfig {
                local_path: unauth_target.to_string_lossy().to_string(),
            }),
            schedule: None,
        };
        fs::write(
            proj.join(".niko-buddy").join("sync-config.json"),
            serde_json::to_string_pretty(&malicious_cfg).unwrap(),
        )
        .unwrap();

        let proj_str = proj.to_string_lossy().to_string();
        let art_str = artifact.to_string_lossy().to_string();

        crate::fs_scope::with_test_scope_override(true, None, || {
            crate::fs_scope::register_project_root(&proj).expect("register authorized project");

            let cfg_err = tauri::async_runtime::block_on(sync_configure(
                proj_str.clone(),
                malicious_cfg.clone(),
            ))
            .expect_err("sync_configure must reject unauthorized local target");
            assert!(cfg_err.contains("FS_SCOPE_DENIED"), "cfg_err: {cfg_err}");

            let test_err = tauri::async_runtime::block_on(sync_test(proj_str.clone()))
                .expect_err("sync_test must reject unauthorized local target from disk config");
            assert!(test_err.contains("FS_SCOPE_DENIED"), "test_err: {test_err}");

            let push_err = tauri::async_runtime::block_on(sync_push(
                proj_str.clone(),
                art_str.clone(),
                "dev-sec".into(),
            ))
            .expect_err("sync_push must reject unauthorized local target from disk config");
            assert!(push_err.contains("FS_SCOPE_DENIED"), "push_err: {push_err}");

            let pull_err = tauri::async_runtime::block_on(sync_pull(
                proj_str.clone(),
                "manifest-1".into(),
                "dev-sec".into(),
            ))
            .expect_err("sync_pull must reject unauthorized local target from disk config");
            assert!(pull_err.contains("FS_SCOPE_DENIED"), "pull_err: {pull_err}");

            crate::fs_scope::grant_dir_subtree(&unauth_target).expect("grant target dir");
            let ok_test = tauri::async_runtime::block_on(sync_test(proj_str.clone()))
                .expect("sync_test succeeds after explicit dir grant");
            assert!(ok_test.ok, "expected ok after grant: {:?}", ok_test);
        });

        let _ = fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;

    struct TempDirGuard {
        root: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "nb-w30-synctarget-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&root).expect("create temp root");
            Self {
                root,
                junctions: Vec::new(),
            }
        }

        #[cfg(any(windows, unix))]
        fn make_junction(&mut self, rel_link: &str, target: &Path) -> Option<PathBuf> {
            let link = self.root.join(rel_link);
            if let Some(parent) = link.parent() {
                fs::create_dir_all(parent).ok()?;
            }
            #[cfg(windows)]
            let ok = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            #[cfg(unix)]
            let ok = std::os::unix::fs::symlink(target, &link).is_ok();
            if ok {
                self.junctions.push(link.clone());
                Some(link)
            } else {
                None
            }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            for j in self.junctions.iter().rev() {
                #[cfg(windows)]
                let _ = fs::remove_dir(j);
                #[cfg(not(windows))]
                let _ = fs::remove_file(j);
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    struct W30MemoryTarget {
        objects: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
    }

    impl W30MemoryTarget {
        fn new() -> Self {
            Self {
                objects: std::sync::Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl SyncTarget for W30MemoryTarget {
        async fn list(&self, path: &str) -> Result<Vec<String>, String> {
            let guard = self.objects.lock().unwrap();
            Ok(guard
                .keys()
                .filter(|k| path.is_empty() || k.starts_with(path))
                .cloned()
                .collect())
        }

        async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
            let guard = self.objects.lock().unwrap();
            guard
                .get(path)
                .cloned()
                .ok_or_else(|| format!("[w30] missing object {path}"))
        }

        async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
            assert_remote_key_allowed(path)?;
            self.objects
                .lock()
                .unwrap()
                .insert(path.to_string(), bytes.to_vec());
            Ok(())
        }
    }

    #[test]
    fn all_nine_commands_full_unlocked_local_lifecycle() {
        let tmp = TempDirGuard::new("lifecycle");
        let proj = tmp.root.join("NovelProj");
        let paired = tmp.root.join("PairedSync");
        let exports = tmp.root.join("Exports");
        fs::create_dir_all(&proj).expect("create proj");
        fs::create_dir_all(&paired).expect("create paired");
        fs::create_dir_all(&exports).expect("create exports");

        let artifact = exports.join("novel-bundle.zip");
        fs::write(&artifact, b"PK\x03\x04w30-sync-artifact-payload").expect("write artifact");

        let proj_str = proj.to_string_lossy().to_string();
        let art_str = artifact.to_string_lossy().to_string();

        crate::fs_scope::with_test_scope_override(false, None, || {
            tauri::async_runtime::block_on(async {
                // 1) 未配置时读取配置与连接测试。
                let read0 = sync_config_read(proj_str.clone())
                    .await
                    .expect("read unconfigured");
                assert!(read0.is_none());

                let test0 = sync_test(proj_str.clone())
                    .await
                    .expect("test unconfigured");
                assert!(!test0.ok);
                assert!(
                    test0.message.contains("not configured"),
                    "{}",
                    test0.message
                );

                // 2) endpoint=local 缺少 local 块时配置期拒绝。
                let missing_local_cfg = SyncConfigFile {
                    endpoint: LOCAL_ENDPOINT.to_string(),
                    root: String::new(),
                    credential_ref: String::new(),
                    enabled: true,
                    github: None,
                    local: None,
                    schedule: None,
                };
                let err_cfg = sync_configure(proj_str.clone(), missing_local_cfg)
                    .await
                    .expect_err("missing local block must error");
                assert!(err_cfg.contains("requires a local block"), "got: {err_cfg}");

                // 3) 写入合法本地目标配置并读回校验。
                let valid_cfg = SyncConfigFile {
                    endpoint: LOCAL_ENDPOINT.to_string(),
                    root: String::new(),
                    credential_ref: String::new(),
                    enabled: true,
                    github: None,
                    local: Some(LocalFolderConfig {
                        local_path: paired.to_string_lossy().to_string(),
                    }),
                    schedule: None,
                };
                sync_configure(proj_str.clone(), valid_cfg)
                    .await
                    .expect("configure local target");

                let read1 = sync_config_read(proj_str.clone())
                    .await
                    .expect("read configured")
                    .expect("some config");
                assert!(read1.is_local());
                assert!(read1.enabled);

                // 4) 本地目标连接测试与状态查询。
                let test1 = sync_test(proj_str.clone()).await.expect("test local");
                assert!(test1.ok, "expected local ok: {:?}", test1);

                let status = sync_status(proj_str.clone()).await.expect("status");
                assert!(status.configured);
                assert!(status.enabled);

                // 5) 首次推送与重复推送（unchanged）。
                let push1 = sync_push(proj_str.clone(), art_str.clone(), "dev-w30".into())
                    .await
                    .expect("first push");
                assert_eq!(push1.manifest_id, "novel-bundle");
                assert_eq!(push1.revision, 1);
                assert!(!push1.unchanged);

                let push2 = sync_push(proj_str.clone(), art_str.clone(), "dev-w30".into())
                    .await
                    .expect("second push unchanged");
                assert!(push2.unchanged);

                // 6) 首次拉取落盘快照（apply），再次拉取命中已快照（unchanged）。
                let pull1 = sync_pull(
                    proj_str.clone(),
                    push1.manifest_id.clone(),
                    "dev-w30".into(),
                )
                .await
                .expect("first pull");
                assert_eq!(pull1.decision, "apply");
                assert!(pull1.snapshot_dir.is_some());

                let pull2 = sync_pull(
                    proj_str.clone(),
                    push1.manifest_id.clone(),
                    "dev-w30".into(),
                )
                .await
                .expect("second pull unchanged");
                assert_eq!(pull2.decision, "unchanged");

                // 7) 冲突列表为空、批次明细包含 push 与 pull 记录。
                let conflicts = sync_conflicts(proj_str.clone()).await.expect("conflicts");
                assert!(conflicts.is_empty());

                let batches = sync_batches(proj_str.clone()).await.expect("batches");
                assert!(
                    batches.len() >= 2,
                    "expected push+pull batches: {batches:?}"
                );

                // 8) 空逐项裁决被命令层拒绝并返回明确错误。
                let err_empty_items = sync_apply_per_item_decision(
                    proj_str.clone(),
                    push1.manifest_id.clone(),
                    1,
                    "pull".into(),
                    batches[0].ts.clone(),
                    "dev-w30".into(),
                    "tester".into(),
                    vec![],
                )
                .await
                .expect_err("empty per-item decision should be rejected");
                assert!(
                    err_empty_items.contains("no per-item decisions supplied"),
                    "got: {err_empty_items}"
                );
            });
        });
    }

    #[test]
    fn build_target_variants_and_configured_target_forwarding() {
        let tmp = TempDirGuard::new("build-target");
        let proj = tmp.root.join("Proj");
        let local_dir = tmp.root.join("LocalStore");
        fs::create_dir_all(&proj).expect("proj");
        fs::create_dir_all(&local_dir).expect("local");

        // 1) local 缺少 local 块。
        let bad_local = SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        };
        let e1 = build_target(&bad_local, &proj)
            .err()
            .expect("local without block");
        assert!(e1.contains("requires a local block"), "got: {e1}");

        // 2) github 缺少 github 块。
        let bad_gh = SyncConfigFile {
            endpoint: GITHUB_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: "nb:github:acct".to_string(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        };
        let e2 = build_target(&bad_gh, &proj)
            .err()
            .expect("github without block");
        assert!(e2.contains("requires a github block"), "got: {e2}");

        // 3) 合法 github 配置构造 ConfiguredTarget::GitHub（不触网）。
        let gh_cfg: SyncConfigFile = serde_json::from_value(serde_json::json!({
            "endpoint": GITHUB_ENDPOINT,
            "root": "",
            "credential_ref": "nb:github:acct",
            "enabled": true,
            "github": {
                "owner": "demo-org",
                "repo": "demo-repo",
                "branch": "main",
                "pathPrefix": "sync"
            }
        }))
        .expect("deserialize github config");
        assert!(matches!(
            build_target(&gh_cfg, &proj).expect("build github"),
            ConfiguredTarget::GitHub(_)
        ));

        // 4) 合法 webdav 配置构造 ConfiguredTarget::WebDav（不触网）。
        let dav_cfg = SyncConfigFile {
            endpoint: "https://dav.example.com".to_string(),
            root: "backups".to_string(),
            credential_ref: "nb:webdav:acct".to_string(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        };
        assert!(matches!(
            build_target(&dav_cfg, &proj).expect("build webdav"),
            ConfiguredTarget::WebDav(_)
        ));

        // 5) 合法 local 配置通过 ConfiguredTarget::Local 转发 put / list / get。
        let local_cfg = SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(LocalFolderConfig {
                local_path: local_dir.to_string_lossy().to_string(),
            }),
            schedule: None,
        };
        let target = build_target(&local_cfg, &proj).expect("build local");
        assert!(matches!(target, ConfiguredTarget::Local(_)));
        let sample_stage = tmp.root.join("sample-stage");
        fs::create_dir_all(&sample_stage).expect("sample stage");
        fs::write(sample_stage.join("doc.bin"), b"hello local target").expect("doc");
        let sample_manifest = archive::build_manifest(&sample_stage).expect("build manifest");
        let sample_bytes = serde_json::to_vec(&sample_manifest).expect("encode manifest");
        tauri::async_runtime::block_on(async {
            target
                .put("demo/rev-1/manifest.json", &sample_bytes)
                .await
                .expect("put");
            let keys = target.list("demo").await.expect("list");
            assert!(keys.iter().any(|k| k.ends_with("manifest.json")));
            let got = target.get("demo/rev-1/manifest.json").await.expect("get");
            assert_eq!(got, sample_bytes);
        });
    }

    #[test]
    fn conflict_file_name_and_journal_line_helpers() {
        let e_dev = conflict_file_name("!!!", "2026-12-09").expect_err("symbol-only device");
        assert!(e_dev.contains("non-empty safe token"), "got: {e_dev}");

        let e_ts = conflict_file_name("dev_1", "abc---").expect_err("digitless ts");
        assert!(e_ts.contains("must contain digits"), "got: {e_ts}");

        let name = conflict_file_name("dev_1!@#", "2026-12-09T01:02:03Z").expect("valid name");
        assert_eq!(name, ".conflict-dev_1-2026-12-09010203");

        let entry = SyncJournalEntry {
            manifest_id: "book".into(),
            revision: 3,
            device_id: "dev_1".into(),
            direction: "push".into(),
            ts: "20261209010203".into(),
            content_hash: "sha256:abc".into(),
            base_rev: Some(2),
            base_content_hash: Some("sha256:prev".into()),
        };
        let line = journal_line(&entry).expect("encode journal line");
        assert!(!line.contains('\n'));
        assert!(line.contains("\"manifest_id\":\"book\""));
    }

    #[test]
    fn push_and_pull_impl_error_paths() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("push-pull-err");
        let proj = tmp.root.join("Proj");
        fs::create_dir_all(&proj).expect("proj");
        let target = W30MemoryTarget::new();

        tauri::async_runtime::block_on(async {
            // 1) push_impl: 控制字符路径拒绝。
            let e_ctrl = push_impl(
                &target,
                &proj,
                Path::new("bad\nartifact.zip"),
                "dev",
                "20261209010000",
            )
            .await
            .expect_err("control char must fail");
            assert!(e_ctrl.contains("control characters"), "got: {e_ctrl}");

            // 2) push_impl: 缺失产物拒绝。
            let e_miss = push_impl(
                &target,
                &proj,
                &tmp.root.join("missing.zip"),
                "dev",
                "20261209010000",
            )
            .await
            .expect_err("missing artifact must fail");
            assert!(e_miss.contains("not found"), "got: {e_miss}");

            // 3) push_impl: 产物路径是目录拒绝。
            let dir_art = tmp.root.join("dir.zip");
            fs::create_dir_all(&dir_art).expect("dir art");
            let e_dir = push_impl(&target, &proj, &dir_art, "dev", "20261209010000")
                .await
                .expect_err("dir artifact must fail");
            assert!(e_dir.contains("not found"), "got: {e_dir}");

            // 4) push_impl: 位于受保护真值面 QM/ 的产物拒绝。
            let qm_dir = proj.join("QM");
            fs::create_dir_all(&qm_dir).expect("qm dir");
            let qm_art = qm_dir.join("truth.md");
            fs::write(&qm_art, b"# truth").expect("qm art");
            let e_qm = push_impl(&target, &proj, &qm_art, "dev", "20261209010000")
                .await
                .expect_err("protected truth surface must fail");
            assert!(e_qm.contains("protected truth surface"), "got: {e_qm}");

            // 5) push_impl: 位于受保护数据目录 .niko-buddy/（项目含 .novel/）的产物拒绝。
            fs::create_dir_all(proj.join(".novel")).expect("novel marker dir");
            let nb_dir = proj.join(".niko-buddy");
            fs::create_dir_all(&nb_dir).expect("nb dir");
            let nb_art = nb_dir.join("leak.zip");
            fs::write(&nb_art, b"secret").expect("nb art");
            let e_nb = push_impl(&target, &proj, &nb_art, "dev", "20261209010000")
                .await
                .expect_err("protected data dir must fail");
            assert!(e_nb.contains("protected data directory"), "got: {e_nb}");

            // 6) push_impl: Windows junction / Unix symlink 产物拒绝。
            #[cfg(any(windows, unix))]
            {
                let ext = tmp.root.join("ext-art");
                fs::create_dir_all(&ext).expect("ext art");
                if let Some(junc) = tmp.make_junction("linked-art.zip", &ext) {
                    let e_j = push_impl(&target, &proj, &junc, "dev", "20261209010000")
                        .await
                        .expect_err("junction artifact must fail");
                    assert!(e_j.contains("symlink or reparse point"), "got: {e_j}");
                }
            }

            // 7) pull_impl: 非法 manifest_id。
            let e_id = pull_impl(&target, &proj, "../bad", "dev", "20261209010000")
                .await
                .expect_err("invalid manifest_id");
            assert!(
                e_id.contains("manifest_id") || e_id.contains("invalid") || e_id.contains("非法"),
                "got: {e_id}"
            );

            // 8) pull_impl: 远端无 revision。
            let e_norev = pull_impl(&target, &proj, "empty-book", "dev", "20261209010000")
                .await
                .expect_err("no remote revision");
            assert!(e_norev.contains("no remote revision"), "got: {e_norev}");

            // 9) pull_impl: 远端 manifest.json 损坏。
            target
                .put("bad-json/rev-1/manifest.json", b"{not valid json")
                .await
                .expect("put bad json");
            let e_json = pull_impl(&target, &proj, "bad-json", "dev", "20261209010000")
                .await
                .expect_err("corrupt manifest json");
            assert!(
                e_json.contains("remote manifest parse failed"),
                "got: {e_json}"
            );

            // 10) pull_impl: 远端块内容哈希不匹配被校验拦截。
            let staging = tmp.root.join("seed-stage");
            fs::create_dir_all(&staging).expect("seed stage");
            fs::write(staging.join("bundle.bin"), b"original block bytes").expect("bundle");
            let manifest = archive::build_manifest(&staging).expect("build manifest");
            archive::pack_blocks(&staging, &manifest, &staging).expect("pack blocks");
            let prefix = remote_revision_dir("tampered-book", 1);
            for block in &manifest.blocks {
                target
                    .put(
                        &format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash),
                        b"tampered bytes!!",
                    )
                    .await
                    .expect("put tampered block");
            }
            target
                .put(
                    &format!("{prefix}/{REMOTE_MANIFEST_FILE}"),
                    &serde_json::to_vec(&manifest).expect("encode manifest"),
                )
                .await
                .expect("put manifest");
            let e_hash = pull_impl(&target, &proj, "tampered-book", "dev", "20261209010000")
                .await
                .expect_err("tampered block hash must fail");
            assert!(
                e_hash.contains("hash")
                    || e_hash.contains("digest")
                    || e_hash.contains("mismatch")
                    || e_hash.contains("校验")
                    || e_hash.contains("block"),
                "got: {e_hash}"
            );
        });
    }

    #[test]
    fn copy_dir_and_commit_pull_decision_variants() {
        #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
        let mut tmp = TempDirGuard::new("copy-and-commit");

        // 1) copy_dir: 源目录不存在。
        let e_walk = copy_dir(&tmp.root.join("missing-src"), &tmp.root.join("dst0"))
            .expect_err("missing src");
        assert!(e_walk.contains("walk failed"), "got: {e_walk}");

        // 2) copy_dir: 正常嵌套拷贝。
        let src = tmp.root.join("src");
        fs::create_dir_all(src.join("nested")).expect("nested");
        fs::write(src.join("nested/a.txt"), b"alpha").expect("write a");
        let dst = tmp.root.join("dst");
        fs::create_dir_all(&dst).expect("dst");
        copy_dir(&src, &dst).expect("copy nested ok");
        assert_eq!(fs::read(dst.join("nested/a.txt")).unwrap(), b"alpha");

        // 3) copy_dir: 目标父目录被同名普通文件阻塞。
        let blocked_dst = tmp.root.join("blocked-dst");
        fs::create_dir_all(&blocked_dst).expect("blocked dst");
        fs::write(blocked_dst.join("nested"), b"blocker").expect("blocker");
        let e_blk = copy_dir(&src, &blocked_dst).expect_err("parent blocked");
        assert!(e_blk.contains("failed"), "got: {e_blk}");

        // 4) copy_dir: 源目录内含 Windows junction / Unix symlink 拒绝拷贝。
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.root.join("ext");
            fs::create_dir_all(&ext).expect("ext");
            fs::write(ext.join("x.txt"), b"x").expect("x");
            if tmp.make_junction("src/junc", &ext).is_some() {
                let dst_j = tmp.root.join("dst-j");
                fs::create_dir_all(&dst_j).expect("dst_j");
                let e_j = copy_dir(&src, &dst_j).expect_err("junction copy rejected");
                assert!(e_j.contains("refusing to copy symlink entry"), "got: {e_j}");
            }
        }

        // 5) commit_pull_decision 覆盖 RefuseStale / KeepBoth / Apply 三分支。
        let proj = tmp.root.join("CommitProj");
        let remote_staging = tmp.root.join("RemoteStage");
        fs::create_dir_all(&proj).expect("proj");
        fs::create_dir_all(&remote_staging).expect("staging");
        fs::write(remote_staging.join("chapter.bin"), b"chapter data").expect("chapter");
        let manifest = archive::build_manifest(&remote_staging).expect("manifest");
        let manifest_bytes = serde_json::to_vec(&manifest).expect("manifest bytes");

        let ctx = PullCommitCtx {
            project_path: &proj,
            remote_staging: &remote_staging,
            manifest_id: "story",
            remote_revision: 2,
            manifest: &manifest,
            manifest_bytes: &manifest_bytes,
            device_id: "dev-c",
            timestamp: "20261209020000",
            base_rev: Some(1),
            base_content_hash: Some("sha256:base".into()),
            elapsed_ms: 5,
        };

        crate::fs_scope::with_test_scope_override(false, None, || {
            let r_refused = commit_pull_decision(
                &ctx,
                PullDecision::RefuseStale {
                    local: 4,
                    remote: 2,
                },
            )
            .expect("refuse stale ok");
            assert_eq!(r_refused.decision, "refuse_stale");
            assert!(r_refused.snapshot_dir.is_none());

            let r_keep = commit_pull_decision(
                &ctx,
                PullDecision::KeepBoth {
                    conflict_name: ".conflict-dev-c-20261209020000".into(),
                },
            )
            .expect("keep both ok");
            assert_eq!(r_keep.decision, "keep_both");
            assert!(r_keep.conflict_path.is_some());
            assert!(proj
                .join(".novel/.conflict-dev-c-20261209020000")
                .join(REMOTE_MANIFEST_FILE)
                .is_file());

            let r_apply = commit_pull_decision(&ctx, PullDecision::Apply).expect("apply ok");
            assert_eq!(r_apply.decision, "apply");
            assert!(r_apply.snapshot_dir.is_some());
            assert!(proj
                .join(".novel/snapshots/remote-story-rev-2")
                .join(REMOTE_MANIFEST_FILE)
                .is_file());
        });
    }

    #[test]
    fn def_w2_058_protected_zone_canonicalize_and_snapshot_probe_fail_closed() {
        let tmp = TempDirGuard::new("def-w2-058");
        let missing_artifact = tmp.root.join("missing-export.zip");
        let canon_err = assert_artifact_outside_protected_data_zone(&missing_artifact)
            .expect_err("un-canonicalizable artifact must fail closed");
        assert!(canon_err.contains("canonicalize"), "{canon_err}");

        let protected_artifact = tmp.root.join(".novel/export.zip");
        fs::create_dir_all(protected_artifact.parent().unwrap()).expect("dir");
        fs::write(&protected_artifact, b"zip").expect("write");
        let zone_err = assert_artifact_outside_protected_data_zone(&protected_artifact)
            .expect_err("protected data zone artifact must be blocked");
        assert!(zone_err.contains("protected data directory"), "{zone_err}");

        let safe_artifact = tmp.root.join("exports/book.zip");
        fs::create_dir_all(safe_artifact.parent().unwrap()).expect("dir");
        fs::write(&safe_artifact, b"zip").expect("write");
        assert_artifact_outside_protected_data_zone(&safe_artifact)
            .expect("safe existing artifact should pass");

        let snap_missing = tmp.root.join(".novel/snapshots/remote-demo-rev-9");
        assert!(!check_snapshot_dir_present(&snap_missing).expect("missing is false"));

        let snap_dir = tmp.root.join(".novel/snapshots/remote-demo-rev-1");
        fs::create_dir_all(&snap_dir).expect("snap dir");
        assert!(check_snapshot_dir_present(&snap_dir).expect("dir is true"));

        let snap_file = tmp.root.join(".novel/snapshots/remote-demo-rev-2");
        fs::write(&snap_file, b"not-a-dir").expect("snap file");
        let snap_err = check_snapshot_dir_present(&snap_file)
            .expect_err("non-directory snapshot path must fail closed");
        assert!(snap_err.contains("non-directory"), "{snap_err}");
    }
}
