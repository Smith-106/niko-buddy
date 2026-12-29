// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-004 云端备份（WebDAV / GitHub / 本地文件夹三传输适配器 + 推送 / 拉取 / 冲突保留）。
//!
//! 定位：既有备份链的传输目标适配器（非第二引擎），仅同步导出产物；拉取为显式快照入库
//! （`.novel/snapshots/`），绝不替换工作树。刻意与持续性文件监听通道隔离，避免污染
//! `.novel/status.json`（见 `does_not_merge_live_sync_engine` 自检）。
//!
//! 真值边界（INV-3）：远端副本皆非真值，键不得镜像真值面（[`assert_remote_key_allowed`]），
//! 本地落点仅接受 `Allow`（[`assert_local_target_allowed`]）。冲突（同版本号异指纹）保留
//! `.conflict-<device>-<timestamp>` 副本，远端较旧拒绝覆盖，默认裁决「保留两者」。
//! 凭据仅存 `credential_ref`（`nb:<domain>:<account>`），不可用时禁用目标，禁明文回退。
//!
//! 传输实现：[`WebDavTarget`]、[`GitHubTarget`]（`nb:github:<account>`，阈值
//! [`CONTENTS_API_MAX_BYTES`]，[`choose_transfer_path`]）与 [`LocalFolderTarget`]
//! （[`LOCAL_ENDPOINT`]，无需凭据），均实现 [`SyncTarget`] 并在 [`build_target`] 收敛为
//! [`ConfiguredTarget`]，复用同一套推送 / 拉取 / 冲突裁决 / journal 编排。

use std::{
    fs,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
};

#[cfg(test)]
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use crate::canon::archive;
use crate::commands::secret_store::{is_available_sync, store_status_sync};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

#[cfg(test)]
use super::sync_target_config::{
    assert_config_no_secret_plaintext, load_config, validate_schedule, SyncScheduleFile,
};
use super::sync_target_config::{
    check_snapshot_dir_present, now_ts, open_target_file, record_pull_items, unique_run_token,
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

use super::sync_target_local::{assert_local_target_scope, local_test};
pub(crate) use super::sync_target_local::{
    is_local_endpoint, validate_local_config, LocalFolderTarget,
};
#[cfg(test)]
pub(crate) use super::sync_target_local::{
    LocalFolderConfig, LOCAL_ENDPOINT, LOCAL_WALK_MAX_DEPTH,
};

#[path = "sync_target_retry.rs"]
pub(crate) mod sync_target_retry;
#[cfg(test)]
use sync_target_retry::copy_dir;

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
pub trait SyncTarget: Sync {
    /// 列举 `path` 前缀下的对象键（相对目标根，POSIX 分隔符）。
    fn list(&self, path: &str) -> impl Future<Output = Result<Vec<String>, String>> + Send;
    /// 读取单个对象的字节。
    fn get(&self, path: &str) -> impl Future<Output = Result<Vec<u8>, String>> + Send;
    /// 写入单个对象。
    fn put(&self, path: &str, bytes: &[u8]) -> impl Future<Output = Result<(), String>> + Send;
    /// 检查远端对象是否已存在（默认返回 `Ok(false)` 保持既有目标与测试实现向后兼容）。
    fn exists(&self, _path: &str) -> impl Future<Output = Result<bool, String>> + Send {
        async { Ok(false) }
    }
}

type SyncBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

trait SyncTargetDyn: Sync {
    fn list_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<Vec<String>, String>>;
    fn get_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<Vec<u8>, String>>;
    fn put_dyn<'a>(
        &'a self,
        path: &'a str,
        bytes: &'a [u8],
    ) -> SyncBoxFuture<'a, Result<(), String>>;
    fn exists_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<bool, String>>;
}

impl<T: SyncTarget + Sync> SyncTargetDyn for T {
    fn list_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(self.list(path))
    }
    fn get_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(self.get(path))
    }
    fn put_dyn<'a>(
        &'a self,
        path: &'a str,
        bytes: &'a [u8],
    ) -> SyncBoxFuture<'a, Result<(), String>> {
        Box::pin(self.put(path, bytes))
    }
    fn exists_dyn<'a>(&'a self, path: &'a str) -> SyncBoxFuture<'a, Result<bool, String>> {
        Box::pin(self.exists(path))
    }
}

// ── 目标收敛：三传输实现 → 一个 [`ConfiguredTarget`] ──────────────────────────

/// 由配置选出的传输目标（枚举转发把选型收敛到一处，避免各命令重复分派）。
pub enum ConfiguredTarget {
    WebDav(WebDavTarget),
    GitHub(GitHubTarget),
    Local(LocalFolderTarget),
}

impl SyncTarget for ConfiguredTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        match self {
            ConfiguredTarget::WebDav(t) => t.list(path).await,
            ConfiguredTarget::GitHub(t) => t.list(path).await,
            ConfiguredTarget::Local(t) => t.list(path).await,
        }
    }
    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        match self {
            ConfiguredTarget::WebDav(t) => t.get(path).await,
            ConfiguredTarget::GitHub(t) => t.get(path).await,
            ConfiguredTarget::Local(t) => t.get(path).await,
        }
    }
    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        match self {
            ConfiguredTarget::WebDav(t) => t.put(path, bytes).await,
            ConfiguredTarget::GitHub(t) => t.put(path, bytes).await,
            ConfiguredTarget::Local(t) => t.put(path, bytes).await,
        }
    }
    async fn exists(&self, path: &str) -> Result<bool, String> {
        match self {
            ConfiguredTarget::WebDav(t) => t.exists(path).await,
            ConfiguredTarget::GitHub(t) => t.exists(path).await,
            ConfiguredTarget::Local(t) => t.exists(path).await,
        }
    }
}

/// 按 `endpoint` 构造传输目标（配置期校验已在 [`load_config_file`] 内完成）。
pub fn build_target(
    file: &SyncConfigFile,
    project_path: &Path,
) -> Result<ConfiguredTarget, String> {
    if file.is_local() {
        let local = file
            .local
            .as_ref()
            .ok_or_msg("[sync_target] endpoint=local requires a local block {localPath}")?;
        return Ok(ConfiguredTarget::Local(LocalFolderTarget::new(
            local,
            &file.credential_ref,
        )?));
    }
    if file.is_github() {
        let github = file
            .github
            .as_ref()
            .ok_or_msg("[sync_target] endpoint=github requires a github block")?;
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

async fn open_and_build_target(
    op: &'static str,
    project_path: &Path,
    access: crate::fs_scope::Access,
    build: impl FnOnce(&SyncConfigFile, &Path) -> Result<ConfiguredTarget, String>,
) -> Result<ConfiguredTarget, String> {
    let p = project_path.to_path_buf();
    let file = crate::panic_guard::run_guarded_blocking(op, move || open_target_file(&p)).await?;
    let target = build(&file, project_path)?;
    if let ConfiguredTarget::Local(ref local_target) = target {
        assert_local_target_scope(local_target.root(), access)?;
    }
    Ok(target)
}

/// 按已启用配置推送导出产物（命令层与调度器共用同一入口）。
pub async fn push_configured(
    project_path: &Path,
    artifact_path: &Path,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPushResult, String> {
    push_configured_with(
        project_path,
        artifact_path,
        device_id,
        timestamp,
        build_target,
    )
    .await
}

async fn push_configured_with(
    project_path: &Path,
    artifact_path: &Path,
    device_id: &str,
    timestamp: &str,
    build: impl FnOnce(&SyncConfigFile, &Path) -> Result<ConfiguredTarget, String>,
) -> Result<SyncPushResult, String> {
    let target = open_and_build_target(
        "sync_push_open_target",
        project_path,
        crate::fs_scope::Access::Write,
        build,
    )
    .await?;
    push_impl_dyn(&target, project_path, artifact_path, device_id, timestamp).await
}

/// 轻量检查远端最高版本的 manifest 是否已与本地水位（revision 与 content_hash）一致，
/// 避免调度器在内容未变时重复下载数据块（#137.3）。
pub(super) async fn remote_head_matches_local(
    project_path: &Path,
    manifest_id: &str,
    local_revision: u64,
    local_content_hash: &str,
) -> Result<bool, String> {
    if local_revision == 0 || local_content_hash.is_empty() {
        return Ok(false);
    }
    crate::agent_gate_policy::validate_safe_single_segment(manifest_id, "manifest_id")?;
    let target = open_and_build_target(
        "sync_head_open_target",
        project_path,
        crate::fs_scope::Access::Read,
        build_target,
    )
    .await?;
    let keys = target.list_dyn(manifest_id).await?;
    let Some(remote_revision) = keys.iter().filter_map(|key| parse_remote_revision(key)).max() else {
        return Ok(false);
    };
    if remote_revision > local_revision {
        return Ok(false);
    }
    let prefix = remote_revision_dir(manifest_id, remote_revision);
    let manifest_bytes = target
        .get_dyn(&format!("{prefix}/{REMOTE_MANIFEST_FILE}"))
        .await?;
    let manifest: archive::ArchiveManifest = serde_json::from_slice(&manifest_bytes)
        .ctx("[sync_target] remote manifest parse failed")?;
    archive::validate_manifest(&manifest)?;
    Ok(remote_revision == local_revision && manifest.content_digest == local_content_hash)
}

/// 按已启用配置拉取（命令层与调度器共用同一入口；冲突 / journal 语义零改动）。
pub async fn pull_configured(
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    pull_configured_with(
        project_path,
        manifest_id,
        device_id,
        timestamp,
        build_target,
    )
    .await
}

async fn pull_configured_with(
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
    build: impl FnOnce(&SyncConfigFile, &Path) -> Result<ConfiguredTarget, String>,
) -> Result<SyncPullResult, String> {
    let target = open_and_build_target(
        "sync_pull_open_target",
        project_path,
        crate::fs_scope::Access::Read,
        build,
    )
    .await?;
    pull_impl_dyn(&target, project_path, manifest_id, device_id, timestamp).await
}

// ── 配置 / 守卫 / 版本裁决 / journal / 远端布局 / 结果 DTO ────────────────────

// M3-3：决策纯支撑层已剥离至 `sync_target_decision.rs`，外部 import 面零变化。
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

// M3-3 注：`conflict_file_name` / `journal_line` 留守本文件避免 `-D warnings` 下 unused_imports。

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
    serde_json::to_string(entry).ctx("[sync_target] journal encode failed")
}

// ── Tauri commands：配置 / 测试 / 状态 ─────────────────────────────────────

async fn require_unlocked_and_scope(
    project_path: &str,
    access: crate::fs_scope::Access,
) -> Result<(), String> {
    crate::app_lock::require_unlocked_async().await?;
    crate::fs_scope::assert_path(Path::new(project_path), access)
}

/// 保存云端备份配置。
///
/// `endpoint == "github"` 时 payload 为 `{endpoint, root, credential_ref, enabled,
/// github: {owner, repo, branch, pathPrefix}}`；`credential_ref` 必须是
/// `nb:github:<account>`，否则**配置期**即拒绝（[`validate_github_config`]）。
#[tauri::command]
pub async fn sync_configure(project_path: String, config: SyncConfigFile) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("sync_configure", async move {
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Write).await?;
        if config.is_local() {
            let local = config
                .local
                .as_ref()
                .ok_or_msg("[sync_target] endpoint=local requires a local block")?;
            let local_root = validate_local_config(local, &config.credential_ref)?;
            assert_local_target_scope(&local_root, crate::fs_scope::Access::Write)?;
        }
        crate::panic_guard::run_guarded_blocking("sync_configure", move || {
            save_config_file(Path::new(&project_path), &config)
        })
        .await
    })
    .await
}

/// 读回落盘配置（含 `github` / `local` / `schedule` 块），仍经完整校验。
#[tauri::command]
pub async fn sync_config_read(project_path: String) -> Result<Option<SyncConfigFile>, String> {
    crate::panic_guard::run_guarded_async("sync_config_read", async move {
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Read).await?;
        crate::panic_guard::run_guarded_blocking("sync_config_read", move || {
            load_config_file(Path::new(&project_path))
        })
        .await
    })
    .await
}

type ListWebDavFuture = std::pin::Pin<Box<dyn Future<Output = Result<Vec<String>, String>> + Send>>;

fn list_webdav_root_boxed(c: SyncConfig) -> ListWebDavFuture {
    Box::pin(async move {
        WebDavTarget::new(&c.endpoint, &c.root, &c.credential_ref)
            .list("")
            .await
    })
}

/// 连接测试。凭据不可用时**不降级**：直接回报不可用并要求关闭该目标。
#[tauri::command]
pub async fn sync_test(project_path: String) -> Result<SyncTestResult, String> {
    crate::panic_guard::run_guarded_async("sync_test", async move {
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Read).await?;
        let p = PathBuf::from(&project_path);
        let (file_opt, cred_ok) =
            crate::panic_guard::run_guarded_blocking("sync_test", move || {
                let file = load_config_file(&p)?;
                let ok = file.is_some() && store_status_sync() && is_available_sync();
                Ok((file, ok))
            })
            .await?;
        let mut list_fn = list_webdav_root_boxed;
        sync_test_inner_dyn(Path::new(&project_path), file_opt, cred_ok, &mut list_fn).await
    })
    .await
}

async fn sync_test_inner_dyn(
    project: &Path,
    file_opt: Option<SyncConfigFile>,
    credential_available: bool,
    list_webdav: &mut (dyn FnMut(SyncConfig) -> ListWebDavFuture + Send),
) -> Result<SyncTestResult, String> {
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
    if file.is_local() {
        let local = file
            .local
            .as_ref()
            .ok_or_msg("[sync_target] endpoint=local requires a local block")?;
        return local_test(local, &file.credential_ref).await;
    }
    if file.is_github() {
        let github = file
            .github
            .as_ref()
            .ok_or_msg("[sync_target] endpoint=github requires a github block")?;
        return github_test(project, github, &file.credential_ref, credential_available).await;
    }
    let config = file.transport_config();
    let (reachable, object_count, message) = if !credential_available {
        (
            false,
            0usize,
            "[sync_target] credential store unavailable; keep this cloud backup target disabled"
                .to_string(),
        )
    } else {
        match list_webdav(config.clone()).await {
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
}

/// 传输状态（不触网）。
#[tauri::command]
pub async fn sync_status(project_path: String) -> Result<SyncStatus, String> {
    crate::panic_guard::run_guarded_async("sync_status", async move {
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Read).await?;
        crate::panic_guard::run_guarded_blocking("sync_status", move || {
            status_impl(Path::new(&project_path))
        })
        .await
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
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Write).await?;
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

/// [`sync_push`] 的同步实现（目标可注入；入口持项目级同步互斥锁 F-009）。
#[cfg(test)]
pub async fn push_impl<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    artifact_path: &Path,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPushResult, String> {
    push_impl_dyn(target, project_path, artifact_path, device_id, timestamp).await
}

async fn push_impl_dyn(
    target: &dyn SyncTargetDyn,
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
    let project_for_reconcile = project_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("sync_push_reconcile", move || {
        sync_target_retry::reconcile_pending_push_journal(&project_for_reconcile)
    })
    .await?;
    let project_for_check = project_path.to_path_buf();
    let artifact_for_check = artifact_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("sync_push_inspect_artifact", move || {
        sync_target_retry::inspect_push_artifact(&project_for_check, &artifact_for_check)
    })
    .await?;

    let manifest_id = artifact_path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .filter(|stem| !stem.is_empty())
        .ok_or_msg("[sync_target] artifact has no usable file stem")?;
    crate::agent_gate_policy::validate_safe_single_segment(&manifest_id, "manifest_id")?;
    let file_name = artifact_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .ok_or_msg("[sync_target] artifact has no file name")?;
    crate::agent_gate_policy::validate_safe_single_segment(&file_name, "artifact file name")?;

    // 暂存目录不可碰撞：时间戳只到秒，加 pid + 进程内序号（即使互斥失效/跨进程也不撞）。
    let staging = project_path.join(format!(".sync-staging-{}", unique_run_token(timestamp)));
    remove_staging_dir("sync_push_cleanup_init", staging.clone()).await;
    let outcome = push_staged_dyn(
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
    remove_staging_dir("sync_push_cleanup", staging).await;
    outcome
}

async fn remove_staging_dir(label: &'static str, dir: PathBuf) {
    let _ = crate::panic_guard::run_guarded_blocking(label, move || {
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    })
    .await;
}

async fn upload_missing_blocks_dyn(
    target: &dyn SyncTargetDyn,
    staging: &Path,
    prefix: &str,
    manifest: &archive::ArchiveManifest,
) -> Result<u64, String> {
    let mut total_bytes = 0u64;
    let mut uploaded_hashes = std::collections::HashSet::new();
    for block in &manifest.blocks {
        if !uploaded_hashes.insert(block.hash.as_str()) {
            continue;
        }
        let key = format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash);
        assert_remote_key_allowed(&key)?;
        match target.exists_dyn(&key).await {
            Ok(true) => {
                log::info!("[sync_target] remote block already exists, skipping upload: {key}");
                continue;
            }
            Ok(false) => {}
            Err(err) => {
                log::warn!(
                    "[sync_target] remote block existence check failed for {key}, continuing upload: {err}"
                );
            }
        }
        let block_path = staging.join(REMOTE_BLOCKS_DIR).join(&block.hash);
        let bytes = crate::panic_guard::run_guarded_blocking("sync_push_read_block", move || {
            fs::read(&block_path).ctx("[sync_target] read staged block failed")
        })
        .await?;
        total_bytes += bytes.len() as u64;
        target.put_dyn(&key, &bytes).await?;
    }
    Ok(total_bytes)
}

#[allow(clippy::too_many_arguments)]
async fn push_staged_dyn(
    target: &dyn SyncTargetDyn,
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
    let (manifest, base, next_revision) =
        crate::panic_guard::run_guarded_blocking("sync_push_stage", move || {
            fs::create_dir_all(&staging_for_pack).ctx("[sync_target] create staging failed")?;
            fs::copy(
                &artifact_for_pack,
                staging_for_pack.join(&file_name_for_pack),
            )
            .ctx("[sync_target] stage artifact failed")?;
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
        .await?;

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

    let total_bytes = upload_missing_blocks_dyn(target, staging, &prefix, &manifest).await?;
    // 清单最后写（提交点）。
    let manifest_key = format!("{prefix}/{REMOTE_MANIFEST_FILE}");
    assert_remote_key_allowed(&manifest_key)?;
    let manifest_path = staging.join(REMOTE_MANIFEST_FILE);
    let encoded = crate::panic_guard::run_guarded_blocking("sync_push_read_manifest", move || {
        fs::read(&manifest_path).ctx("[sync_target] read staged manifest failed")
    })
    .await?;
    target.put_dyn(&manifest_key, &encoded).await?;

    // G2b + #202.5：远端提交成功后回填本地 journal；失败则持久化待对账标记并返回可重试错误。
    let project_for_journal = project_path.to_path_buf();
    let manifest_id_owned = manifest_id.to_string();
    let device_id_owned = device_id.to_string();
    let timestamp_owned = timestamp.to_string();
    let journal_entry = SyncJournalEntry {
        manifest_id: manifest_id_owned.clone(),
        revision,
        device_id: device_id_owned.clone(),
        direction: "push".to_string(),
        ts: timestamp_owned.clone(),
        content_hash: manifest.content_digest.clone(),
        base_rev: Some(base.revision),
        base_content_hash,
    };
    let item_record = SyncItemRecord {
        batch_id: batch_id_of(&manifest_id_owned, &timestamp_owned, "push"),
        manifest_id: manifest_id_owned,
        revision,
        direction: "push".to_string(),
        ts: timestamp_owned,
        device_id: device_id_owned,
        path: file_name.to_string(),
        status: ITEM_STATUS_APPLIED.to_string(),
        duration_ms: started.elapsed().as_millis() as u64,
        error: None,
        decision: None,
        actor: None,
        decided_at: None,
    };
    crate::panic_guard::run_guarded_blocking("sync_push_write_journal", move || {
        sync_target_retry::record_push_journal_or_reconcile(
            &project_for_journal,
            journal_entry,
            item_record,
        )
    })
    .await?;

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
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Write).await?;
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

/// [`sync_pull`] 的同步实现（目标可注入；与 [`push_impl`] 共用项目级锁 F-009）。
#[cfg(test)]
pub async fn pull_impl<T: SyncTarget>(
    target: &T,
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    pull_impl_dyn(target, project_path, manifest_id, device_id, timestamp).await
}

async fn pull_impl_dyn(
    target: &dyn SyncTargetDyn,
    project_path: &Path,
    manifest_id: &str,
    device_id: &str,
    timestamp: &str,
) -> Result<SyncPullResult, String> {
    let _guard = try_acquire_sync_run(project_path)?;
    crate::agent_gate_policy::validate_safe_single_segment(manifest_id, "manifest_id")?;
    let project_for_reconcile = project_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("sync_pull_reconcile", move || {
        sync_target_retry::reconcile_pending_push_journal(&project_for_reconcile)
    })
    .await?;
    let keys = target.list_dyn(manifest_id).await?;
    let remote_revision = keys
        .iter()
        .filter_map(|key| parse_remote_revision(key))
        .max()
        .ok_or_fmt(format_args!(
            "[sync_target] no remote revision found for manifest {manifest_id}"
        ))?;
    let prefix = remote_revision_dir(manifest_id, remote_revision);

    let manifest_bytes = target
        .get_dyn(&format!("{prefix}/{REMOTE_MANIFEST_FILE}"))
        .await?;
    let manifest: archive::ArchiveManifest = serde_json::from_slice(&manifest_bytes)
        .ctx("[sync_target] remote manifest parse failed")?;
    archive::validate_manifest(&manifest)?;

    // F-010：远端版本与本地一致、且该版本的快照目录已存在（已入库过）→ 什么都不做。
    let project_for_check = project_path.to_path_buf();
    let manifest_id_for_check = manifest_id.to_string();
    let (local, snapshot_present) =
        crate::panic_guard::run_guarded_blocking("sync_pull_precheck", move || {
            let local = try_local_state(&project_for_check, &manifest_id_for_check)?;
            let snapshot_path = project_for_check.join(".novel/snapshots").join(format!(
                "remote-{manifest_id_for_check}-rev-{remote_revision}"
            ));
            let snapshot_present = check_snapshot_dir_present(&snapshot_path)?;
            Ok::<(RevisionState, bool), String>((local, snapshot_present))
        })
        .await?;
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
    remove_staging_dir("sync_pull_cleanup_init", remote_staging.clone()).await;
    let result = pull_verified_dyn(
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
    remove_staging_dir("sync_pull_cleanup", remote_staging).await;
    result
}

#[allow(clippy::too_many_arguments)]
async fn stage_verified_pull_blocks_dyn(
    target: &dyn SyncTargetDyn,
    remote_staging: &Path,
    prefix: &str,
    manifest: &archive::ArchiveManifest,
) -> Result<(), String> {
    let blocks_dir = remote_staging.join(REMOTE_BLOCKS_DIR);
    crate::panic_guard::run_guarded_blocking("sync_pull_create_staging", move || {
        fs::create_dir_all(&blocks_dir).ctx("[sync_target] create pull staging failed")
    })
    .await?;

    for block in &manifest.blocks {
        crate::agent_gate_policy::validate_safe_single_segment(&block.hash, "block hash")?;
        let key = format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash);
        let bytes = target.get_dyn(&key).await?;
        if archive::block_hash(&bytes) != block.hash {
            return Err(format!(
                "[sync_target] remote block {} failed hash verification",
                block.hash
            ));
        }
        let staging_root = remote_staging.to_path_buf();
        let block_dest = remote_staging.join(REMOTE_BLOCKS_DIR).join(&block.hash);
        crate::panic_guard::run_guarded_blocking(
            "sync_pull_write_block",
            move || -> Result<(), String> {
                crate::agent_gate_policy::assert_no_symlink_in_ancestors(
                    &staging_root,
                    &block_dest,
                )?;
                crate::commands::fs::write_atomic_physical_bytes(&block_dest, &bytes)
                    .ctx("[sync_target] write pull staging failed")
            },
        )
        .await?;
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

/// #202.5: 委派 `sync_target_retry::commit_staged_pull_dir` 执行临时 staging 目录写齐后原子 rename。
fn prepare_pull_commit_dir(
    ctx: &PullCommitCtx<'_>,
    target_dir: &Path,
    dir_label: &str,
    projected_states: Option<&std::collections::BTreeMap<String, Vec<u8>>>,
) -> Result<usize, String> {
    sync_target_retry::commit_staged_pull_dir(
        ctx.project_path,
        ctx.remote_staging,
        ctx.manifest_bytes,
        REMOTE_MANIFEST_FILE,
        target_dir,
        dir_label,
        &unique_run_token(ctx.timestamp),
        projected_states,
    )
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

fn commit_pull_decision(
    ctx: &PullCommitCtx<'_>,
    decision: PullDecision,
) -> Result<SyncPullResult, String> {
    let project_path = ctx.project_path;
    let manifest_id = ctx.manifest_id;
    let remote_revision = ctx.remote_revision;
    match decision {
        PullDecision::RefuseStale { local, remote } => {
            record_pull_commit_outcome(ctx, remote, "refused", ITEM_STATUS_REFUSED)?;
            Ok(SyncPullResult {
                manifest_id: manifest_id.to_string(),
                remote_revision,
                decision: "refuse_stale".to_string(),
                snapshot_dir: None,
                conflict_path: None,
                message: format!("[sync_target] remote revision {remote} is older than local {local}; local newer state preserved"),
            })
        }
        PullDecision::KeepBoth { conflict_name } => {
            let conflict_dir = project_path.join(".novel").join(&conflict_name);
            let manifest_dest = conflict_dir.join(REMOTE_MANIFEST_FILE);
            assert_local_target_allowed(&manifest_dest)?;
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            let _ = prepare_pull_commit_dir(ctx, &conflict_dir, "conflict", None)?;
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
            // BUG-02：落盘前先在暂存区安全预检并提取 ZIP 备份内的白名单状态文件（含 Zip Slip / 上限防线）。
            let projected_states = sync_target_retry::extract_whitelisted_state_files_from_blocks(
                ctx.remote_staging,
                ctx.manifest,
                false,
                sync_target_retry::ZipExtractLimits::default(),
            )?;
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            let projected_count = prepare_pull_commit_dir(
                ctx,
                &snapshot_dir,
                "snapshot",
                Some(&projected_states),
            )?;
            if projected_count > 0 {
                log::info!(
                    "[sync_target] projected {} whitelisted state file(s) into {}",
                    projected_count,
                    snapshot_dir.display()
                );
            }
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
async fn pull_verified_dyn(
    target: &dyn SyncTargetDyn,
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
    stage_verified_pull_blocks_dyn(target, remote_staging, prefix, manifest).await?;

    // 所有网络 IO 已完成；以下决策与本地落盘全部在同步 `spawn_blocking` 内执行，
    // 持 T4 `FILE_MUTATION_LOCK` 原子写入且绝不跨 `.await`。
    let project_owned = project_path.to_path_buf();
    let staging_owned = remote_staging.to_path_buf();
    let manifest_id_owned = manifest_id.to_string();
    let manifest_owned = manifest.clone();
    let manifest_bytes_owned = manifest_bytes.to_vec();
    let device_id_owned = device_id.to_string();
    let timestamp_owned = timestamp.to_string();
    crate::panic_guard::run_guarded_blocking(
        "sync_pull_commit",
        move || -> Result<SyncPullResult, String> {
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
        },
    )
    .await
}

// ── 冲突裁决 ───────────────────────────────────────────────────────────────

/// 列出本地冲突副本（默认裁决恒为「保留两者」）。
#[tauri::command]
pub async fn sync_conflicts(project_path: String) -> Result<Vec<SyncConflict>, String> {
    crate::panic_guard::run_guarded_async("sync_conflicts", async move {
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Read).await?;
        crate::panic_guard::run_guarded_blocking("sync_conflicts", move || {
            conflicts_impl(Path::new(&project_path))
        })
        .await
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
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Read).await?;
        crate::panic_guard::run_guarded_blocking("sync_batches", move || {
            batches_impl(Path::new(&project_path), BATCH_DETAIL_LIMIT)
        })
        .await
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
        require_unlocked_and_scope(&project_path, crate::fs_scope::Access::Write).await?;
        crate::panic_guard::run_guarded_blocking("sync_apply_per_item_decision", move || {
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
        .await
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "sync_target_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "sync_target_w30_coverage_tests.rs"]
mod w30_coverage_tests;
#[cfg(test)]
#[path = "sync_target_w3c2_tests.rs"]
mod w3c2_tests;
#[cfg(test)]
#[path = "sync_target_w3c3_tests.rs"]
mod w3c3_tests;
#[cfg(test)]
#[path = "sync_target_w3c5_tests.rs"]
mod w3c5_tests;
/// A-F-004 真机冒烟（默认忽略）：真实 HTTP WebDAV 靶端验证（`cargo test --lib sync_target::webdav_smoke -- --ignored --nocapture`）。
#[cfg(test)]
#[path = "sync_target_webdav_smoke_tests.rs"]
mod webdav_smoke;
