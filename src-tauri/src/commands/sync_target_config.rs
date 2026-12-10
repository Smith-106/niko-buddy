// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Sync 目标配置持久化、状态/冲突只读视图、逐项拉取记账与周期互斥守卫（自 `sync_target.rs` 剥离）。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use super::sync_target::{
    append_item_journal, assert_no_secret_plaintext, batch_id_of, try_read_journal,
    validate_config, SyncConfig, SyncConflict, SyncItemRecord, SyncStatus, CONFLICT_PREFIX,
    REMOTE_BLOCKS_DIR, REMOTE_MANIFEST_FILE, SYNC_CONFIG_FILE,
};
use super::sync_target_github::{is_github_endpoint, validate_github_config, GitHubConfig};
use super::sync_target_local::{
    is_inside_project_protected_data_zone, is_local_endpoint, validate_local_config,
    LocalFolderConfig, LOCAL_WALK_MAX_DEPTH,
};
use crate::canon::archive;
use crate::commands::secret_store::is_available_sync;

// ── 配置读写 ───────────────────────────────────────────────────────────────

/// 落盘配置形态：WebDAV 四字段 + 可选的 GitHub 传输块（G1 增量）+ 可选的本地文件夹
/// 传输块（G2a）+ 可选的后台调度块（G2a）。
///
/// 为什么不直接给决策层的 [`SyncConfig`] 加字段：那个结构带 `deny_unknown_fields`
/// 且被既有调用面按四字段构造/断言（`config_has_no_secret_plaintext`）。传输选型块
/// 放在**落盘形态**上，四字段语义与既有校验零变化；未知键仍被拒
/// （见 [`assert_config_no_secret_plaintext`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncConfigFile {
    /// `"local"`（G2a 本地文件夹）、`"github"`（G1 私有仓目标）或 WebDAV 端点 URL。
    pub endpoint: String,
    /// WebDAV 根前缀；GitHub 传输下由 `github.pathPrefix` 承担、本地传输下由
    /// `local.localPath` 承担（本字段忽略）。
    pub root: String,
    /// 凭据引用（`nb:github:<account>` / `nb:webdav:<account>`）；**不是**凭据本体。
    /// 本地文件夹目标不需要凭据，配置期要求其为空串。
    pub credential_ref: String,
    /// 全局同步开关（`sync_enabled`）：关闭时调度器与一切自动触发全停。
    pub enabled: bool,
    /// G1：仅当 `endpoint == "github"` 时必填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<GitHubConfig>,
    /// G2a：仅当 `endpoint == "local"` 时必填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<LocalFolderConfig>,
    /// G2a：后台调度间隔（未配置时按 [`SCHEDULE_DEFAULT_INTERVAL_MINUTES`]）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<SyncScheduleFile>,
}

/// 后台调度间隔档位（分钟）。三档是**契约**：配置期硬校验，越界档位直接拒收。
pub const SCHEDULE_INTERVAL_MINUTES: [u32; 3] = [15, 30, 60];

/// 默认调度间隔（未在配置里指定 `intervalMinutes` 时使用）。
pub const SCHEDULE_DEFAULT_INTERVAL_MINUTES: u32 = 15;

/// 后台调度块（G2a）。线上字段是 camelCase（`intervalMinutes`），同时接受
/// snake_case 别名。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SyncScheduleFile {
    /// 间隔分钟数；只接受 [`SCHEDULE_INTERVAL_MINUTES`] 里的档位。
    #[serde(alias = "interval_minutes")]
    pub interval_minutes: u32,
}

/// 调度块校验（纯函数）：档位必须落在三档之内。
pub fn validate_schedule(schedule: &SyncScheduleFile) -> Result<(), String> {
    if SCHEDULE_INTERVAL_MINUTES.contains(&schedule.interval_minutes) {
        return Ok(());
    }
    Err(format!(
        "[sync_target] schedule interval_minutes must be one of {SCHEDULE_INTERVAL_MINUTES:?} (got {})",
        schedule.interval_minutes
    ))
}

impl SyncConfigFile {
    /// 由决策层四字段配置构造（WebDAV / 既有调用面）。
    ///
    /// 非测试构建下唯一调用者是 [`save_config`]；两者共同构成**四字段兼容入口**
    /// （`sync_configure` 现在走 [`save_config_file`]），保留给既有调用面与单测。
    #[allow(dead_code)]
    pub fn from_transport(config: &SyncConfig) -> Self {
        SyncConfigFile {
            endpoint: config.endpoint.clone(),
            root: config.root.clone(),
            credential_ref: config.credential_ref.clone(),
            enabled: config.enabled,
            github: None,
            local: None,
            schedule: None,
        }
    }

    /// 决策层视图。
    ///
    /// GitHub 传输下 `root` 报 `pathPrefix`、本地文件夹传输下 `root` 报 `localPath`
    /// ——状态出口（[`SyncStatus`]）只有 `root` 一个前缀字段，让 UI 看到**有效**
    /// 目标，而不是一个永远为空的 WebDAV 残留。
    pub fn transport_config(&self) -> SyncConfig {
        let root = if self.is_github() {
            self.github
                .as_ref()
                .map(|github| github.path_prefix.trim().trim_matches('/').to_string())
                .unwrap_or_default()
        } else if self.is_local() {
            self.local
                .as_ref()
                .map(|local| local.local_path.trim().to_string())
                .unwrap_or_default()
        } else {
            self.root.clone()
        };
        SyncConfig {
            endpoint: self.endpoint.trim().to_string(),
            root,
            credential_ref: self.credential_ref.trim().to_string(),
            enabled: self.enabled,
        }
    }

    /// 是否选择了 GitHub 传输目标。
    pub fn is_github(&self) -> bool {
        is_github_endpoint(&self.endpoint)
    }

    /// 是否选择了本地文件夹传输目标。
    pub fn is_local(&self) -> bool {
        is_local_endpoint(&self.endpoint)
    }

    /// 调度间隔（分钟）：显式配置优先，否则默认档。
    pub fn interval_minutes(&self) -> u32 {
        self.schedule
            .as_ref()
            .map(|schedule| schedule.interval_minutes)
            .unwrap_or(SCHEDULE_DEFAULT_INTERVAL_MINUTES)
    }
}

/// 落盘配置校验（纯函数）：按 `endpoint` 分流到 WebDAV / GitHub / 本地三套规则。
pub fn validate_config_file(file: &SyncConfigFile) -> Result<(), String> {
    if file.is_local() {
        let local = file.local.as_ref().ok_or_else(|| {
            "[sync_target] endpoint=local requires a local block {localPath}".to_string()
        })?;
        if file.github.is_some() {
            return Err(
                "[sync_target] a github block is only valid when endpoint=github".to_string(),
            );
        }
        validate_local_config(local, &file.credential_ref)?;
    } else if file.is_github() {
        if file.local.is_some() {
            return Err(
                "[sync_target] a local block is only valid when endpoint=local".to_string(),
            );
        }
        let github = file.github.as_ref().ok_or_else(|| {
            "[sync_target] endpoint=github requires a github block {owner, repo, branch, pathPrefix}"
                .to_string()
        })?;
        validate_github_config(github, &file.credential_ref)?;
    } else {
        if file.github.is_some() {
            return Err(
                "[sync_target] a github block is only valid when endpoint=github".to_string(),
            );
        }
        if file.local.is_some() {
            return Err(
                "[sync_target] a local block is only valid when endpoint=local".to_string(),
            );
        }
        validate_config(&file.transport_config())?;
    }
    if let Some(schedule) = file.schedule.as_ref() {
        validate_schedule(schedule)?;
    }
    Ok(())
}

/// 配置 JSON 的无明文断言（G2a 版）：既有四字段走决策层原断言；带 `github` /
/// `local` / `schedule` 块时额外把子键限死（任何密钥材料字段名一律拒收）。
pub fn assert_config_no_secret_plaintext(raw_json: &str) -> Result<(), String> {
    let parsed: serde_json::Value = serde_json::from_str(raw_json)
        .map_err(|e| format!("[sync_target] config is not valid JSON: {e}"))?;
    let object = parsed
        .as_object()
        .ok_or_else(|| "[sync_target] config must be a JSON object".to_string())?;
    let has_block = ["github", "local", "schedule"]
        .iter()
        .any(|key| object.contains_key(*key));
    if !has_block {
        // 既有四字段配置：直接复用决策层断言（零重复）。
        return assert_no_secret_plaintext(raw_json);
    }
    for key in object.keys() {
        if ![
            "endpoint",
            "root",
            "credential_ref",
            "enabled",
            "github",
            "local",
            "schedule",
        ]
        .contains(&key.as_str())
        {
            return Err(format!(
                "[sync_target] config key '{key}' is not allowed (only endpoint/root/credential_ref/enabled/github/local/schedule)"
            ));
        }
    }
    if let Some(github) = object.get("github") {
        let github = github
            .as_object()
            .ok_or_else(|| "[sync_target] config key 'github' must be an object".to_string())?;
        for key in github.keys() {
            if !["owner", "repo", "branch", "pathPrefix"].contains(&key.as_str()) {
                return Err(format!(
                    "[sync_target] github config key '{key}' is not allowed (only owner/repo/branch/pathPrefix)"
                ));
            }
        }
    }
    if let Some(local) = object.get("local") {
        let local = local
            .as_object()
            .ok_or_else(|| "[sync_target] config key 'local' must be an object".to_string())?;
        for key in local.keys() {
            if !["localPath"].contains(&key.as_str()) {
                return Err(format!(
                    "[sync_target] local config key '{key}' is not allowed (only localPath)"
                ));
            }
        }
    }
    if let Some(schedule) = object.get("schedule") {
        let schedule = schedule
            .as_object()
            .ok_or_else(|| "[sync_target] config key 'schedule' must be an object".to_string())?;
        for key in schedule.keys() {
            if !["intervalMinutes"].contains(&key.as_str()) {
                return Err(format!(
                    "[sync_target] schedule config key '{key}' is not allowed (only intervalMinutes)"
                ));
            }
        }
    }
    Ok(())
}

/// 读取配置（缺失返回 None；存在但非法则报错，不静默降级）。
pub fn load_config(project_path: &Path) -> Result<Option<SyncConfig>, String> {
    Ok(load_config_file(project_path)?.map(|file| file.transport_config()))
}

/// 读取落盘配置（保留 `github` 块；传输执行层需要它来构造目标）。
/// 仅 `ErrorKind::NotFound` 视作未配置（DEF-W2-031），其余 IO 错误（如 EACCES/EBUSY/目录冲突）一律透传。
pub fn load_config_file(project_path: &Path) -> Result<Option<SyncConfigFile>, String> {
    let path = project_path.join(SYNC_CONFIG_FILE);
    let raw = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("[sync_target] read config failed: {e}")),
    };
    assert_config_no_secret_plaintext(&raw)?;
    let file: SyncConfigFile = serde_json::from_str(&raw)
        .map_err(|e| format!("[sync_target] parse config failed: {e}"))?;
    validate_config_file(&file)?;
    Ok(Some(file))
}

/// 写入配置（先经无明文断言与结构校验）。
///
/// 四字段兼容入口：`sync_configure` 现在统一走 [`save_config_file`]（需要保留
/// `github` 块），本函数保留给「只有四字段」的调用面与既有单测。
#[allow(dead_code)]
pub fn save_config(project_path: &Path, config: &SyncConfig) -> Result<(), String> {
    save_config_file(project_path, &SyncConfigFile::from_transport(config))
}

/// 写入落盘配置（含 `github` 块；先经无明文断言与结构校验，持 T4 锁原子落盘）。
pub fn save_config_file(project_path: &Path, file: &SyncConfigFile) -> Result<(), String> {
    validate_config_file(file)?;
    let encoded = serde_json::to_string_pretty(file)
        .map_err(|e| format!("[sync_target] encode config failed: {e}"))?;
    assert_config_no_secret_plaintext(&encoded)?;
    let path = project_path.join(SYNC_CONFIG_FILE);
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("[sync_target] create config dir failed: {e}"))?;
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &path)?;
    crate::commands::fs::write_atomic_physical_bytes(&path, encoded.as_bytes())
        .map_err(|e| format!("[sync_target] write config failed: {e}"))
}

/// [`sync_status`] 的同步实现（供命令与测试共用）。
pub fn status_impl(project_path: &Path) -> Result<SyncStatus, String> {
    let config = load_config(project_path)?;
    let journal = try_read_journal(project_path)?;
    let last = journal.last();
    Ok(SyncStatus {
        configured: config.is_some(),
        enabled: config.as_ref().map(|c| c.enabled).unwrap_or(false),
        endpoint: config
            .as_ref()
            .map(|c| c.endpoint.clone())
            .unwrap_or_default(),
        root: config.as_ref().map(|c| c.root.clone()).unwrap_or_default(),
        credential_ref: config
            .as_ref()
            .map(|c| c.credential_ref.clone())
            .unwrap_or_default(),
        credential_available: is_available_sync(),
        journal_entries: journal.len(),
        last_direction: last.map(|entry| entry.direction.clone()),
        last_manifest_id: last.map(|entry| entry.manifest_id.clone()),
        last_revision: last.map(|entry| entry.revision),
    })
}

/// G2b：把一批「拉取载荷」的逐项明细落账（manifest + 每个内容块）。
///
/// 逐项状态与耗时逐项独立（内容块本身不单独计时 → `0`；批次总耗时由调用方汇总）；
/// 逐项 journal 与传输 journal 分文件，绝不污染 `local_state` 的版本水位。
#[allow(clippy::too_many_arguments)]
pub(crate) fn record_pull_items(
    project_path: &Path,
    manifest_id: &str,
    revision: u64,
    direction: &str,
    device_id: &str,
    timestamp: &str,
    manifest: &archive::ArchiveManifest,
    status: &str,
    duration_ms: u64,
) -> Result<(), String> {
    // 方向入批次键：同一 ts 下 push / pull / refused / conflict 是不同批次（F-002）。
    let batch_id = batch_id_of(manifest_id, timestamp, direction);
    let record = |path: String, status: &str, duration_ms: u64| -> Result<(), String> {
        append_item_journal(
            project_path,
            &SyncItemRecord {
                batch_id: batch_id.clone(),
                manifest_id: manifest_id.to_string(),
                revision,
                direction: direction.to_string(),
                ts: timestamp.to_string(),
                device_id: device_id.to_string(),
                path,
                status: status.to_string(),
                duration_ms,
                error: None,
                decision: None,
                actor: None,
                decided_at: None,
            },
        )
    };
    record(REMOTE_MANIFEST_FILE.to_string(), status, duration_ms)?;
    for block in &manifest.blocks {
        record(format!("{REMOTE_BLOCKS_DIR}/{}", block.hash), status, 0)?;
    }
    Ok(())
}

/// [`sync_conflicts`] 的同步实现（DEF-W2-031：仅 `.novel` 目录 `NotFound` 返回空，其余遍历/读错直接上抛）。
pub fn conflicts_impl(project_path: &Path) -> Result<Vec<SyncConflict>, String> {
    let mut found: Vec<SyncConflict> = Vec::new();
    let novel_dir = project_path.join(".novel");
    let entries = match fs::read_dir(&novel_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(found),
        Err(e) => {
            return Err(format!(
                "[sync_target] read conflict directory '{}' failed: {e}",
                novel_dir.display()
            ));
        }
    };
    let mut names: BTreeMap<String, PathBuf> = BTreeMap::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|e| {
            format!(
                "[sync_target] iterate conflict directory '{}' failed: {e}",
                novel_dir.display()
            )
        })?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(CONFLICT_PREFIX) {
            names.insert(name, entry.path());
        }
    }
    for (name, path) in names {
        let mut size: u64 = 0;
        for walk_res in walkdir::WalkDir::new(&path)
            .follow_links(false)
            .max_depth(LOCAL_WALK_MAX_DEPTH)
        {
            let entry = walk_res.map_err(|e| {
                format!(
                    "[sync_target] walk conflict directory '{}' failed: {e}",
                    path.display()
                )
            })?;
            if !entry.path_is_symlink() && entry.file_type().is_file() {
                let meta = fs::symlink_metadata(entry.path()).map_err(|e| {
                    format!(
                        "[sync_target] stat conflict entry '{}' failed: {e}",
                        entry.path().display()
                    )
                })?;
                size = size.saturating_add(meta.len());
            }
        }
        found.push(SyncConflict {
            name,
            path: path.to_string_lossy().replace('\\', "/"),
            size,
            default_resolution: "keep_both".to_string(),
        });
    }
    Ok(found)
}

/// 打开已启用的传输目标配置（缺失/未启用即报错，不静默降级）。
pub(crate) fn open_target_file(project_path: &Path) -> Result<SyncConfigFile, String> {
    let file = load_config_file(project_path)?
        .ok_or_else(|| "[sync_target] cloud backup is not configured".to_string())?;
    if !file.enabled {
        return Err("[sync_target] cloud backup target is disabled".to_string());
    }
    Ok(file)
}

pub(crate) fn sanitize_token(value: &str) -> String {
    let token: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if token.is_empty() {
        "0".to_string()
    } else {
        token
    }
}

// ── 同步周期互斥（F-009） ─────────────────────────────────────────────────
//
// 为什么需要它：推送 / 拉取的暂存目录、revision 水位（`local_revision + 1`）与 journal
// 追加都是**项目级**共享写面。手动「立即同步」（`sync_now`）与后台调度（`scheduler_loop`）
// 各自取秒级时间戳、互不感知 —— 同一秒内两次触发会：① 同一暂存目录被对方的
// `remove_dir_all` 清空；② 同一 `rev-N+1` 被写两遍（后写覆盖先写）；③ 一方的 manifest
// 指向另一方已删的 block。两个按钮（同步面板 / 设置页）各一个，重叠是正常使用路径。
//
// 语义：**按项目路径**的进程级互斥（不排队，忙即返回可读错误）。调度器与手动同步
// 用同一个 key（项目路径）→ 共用同一把锁；不同项目之间无共享写面，不应被串行化。

/// 互斥表：项目路径 → 占用标志。
pub(crate) fn sync_run_locks() -> &'static Mutex<HashMap<PathBuf, Arc<AtomicBool>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<AtomicBool>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 同步周期互斥守卫（`Drop` 即释放；不持任何跨 await 的 std 锁）。
pub struct SyncRunGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for SyncRunGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// 尝试取得该项目的同步互斥权（已被占用 → Err，调用方自行决定是忙返回还是重试）。
pub fn try_acquire_sync_run(project_path: &Path) -> Result<SyncRunGuard, String> {
    // 规范化路径：同一项目经不同写法（相对 / 绝对 / 符号链接）必须落到同一把锁。
    let key = fs::canonicalize(project_path).unwrap_or_else(|_| project_path.to_path_buf());
    let flag = {
        let mut locks = sync_run_locks()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            locks
                .entry(key)
                .or_insert_with(|| Arc::new(AtomicBool::new(false))),
        )
    };
    if flag
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(
            "[sync_target] another sync cycle is already running for this project; retry after it finishes"
                .to_string(),
        );
    }
    Ok(SyncRunGuard { flag })
}

/// 暂存目录后缀：时间戳 + pid + 进程内序号 → **不可碰撞**。
///
/// 时间戳只到秒：同一秒内两次推送（即使互斥失效、或另一个进程）也不能共用目录。
pub(crate) fn unique_run_token(timestamp: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!(
        "{}-{}-{}",
        sanitize_token(timestamp),
        std::process::id(),
        seq
    )
}

pub(crate) fn now_ts() -> String {
    chrono::Utc::now().format("%Y%m%d%H%M%S").to_string()
}

/// DEF-W2-058：受保护数据区校验遇到 `canonicalize` 失败时按 fail-closed 阻断。
pub(crate) fn assert_artifact_outside_protected_data_zone(artifact: &Path) -> Result<(), String> {
    if is_inside_project_protected_data_zone(artifact) {
        return Err(format!(
            "[sync_target] export artifact must not reside in a protected data directory: {}",
            artifact.display()
        ));
    }
    let canon = fs::canonicalize(artifact).map_err(|e| {
        format!(
            "[sync_target] failed to canonicalize export artifact '{}' for protected-zone check: {e}",
            artifact.display()
        )
    })?;
    if is_inside_project_protected_data_zone(&canon) {
        return Err(format!(
            "[sync_target] export artifact must not reside in a protected data directory: {}",
            artifact.display()
        ));
    }
    Ok(())
}

/// DEF-W2-058：仅 `NotFound` 视作快照缺失；符号链接/非目录/IO 错误一律 fail-closed。
pub(crate) fn check_snapshot_dir_present(snapshot_path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(snapshot_path) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            Err(format!(
                "[sync_target] snapshot path must not be a symlink/reparse point: {}",
                snapshot_path.display()
            ))
        }
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(format!(
            "[sync_target] expected snapshot directory but found non-directory: {}",
            snapshot_path.display()
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!(
            "[sync_target] inspect snapshot directory '{}' failed: {e}",
            snapshot_path.display()
        )),
    }
}

#[cfg(test)]
mod def_w2_031_tests {
    use super::*;

    fn new_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-def-w2-031-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn def_w2_031_load_config_file_distinguishes_missing_from_io_errors() {
        let root = new_temp_dir("config");
        assert!(load_config_file(&root)
            .expect("missing config returns None")
            .is_none());

        // 把 sync-config.json 路径建成目录触发非 NotFound 读错，绝不可伪装成未配置
        let cfg_as_dir = root.join(SYNC_CONFIG_FILE);
        fs::create_dir_all(&cfg_as_dir).expect("create dir at config path");
        let err = load_config_file(&root)
            .expect_err("non-NotFound read error on config path must fail closed");
        assert!(err.contains("read config failed"), "{err}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn def_w2_031_conflicts_impl_propagates_non_not_found_errors() {
        let root = new_temp_dir("conflicts");
        assert!(conflicts_impl(&root)
            .expect("missing .novel returns empty")
            .is_empty());

        // 把 .novel 路径建成普通文件触发非 NotFound read_dir 错误，绝不可隐藏为 0 冲突
        fs::write(root.join(".novel"), b"not-a-dir").expect("write .novel file");
        let err = conflicts_impl(&root)
            .expect_err("unreadable/non-directory .novel must return Err instead of 0 conflicts");
        assert!(err.contains("read conflict directory"), "{err}");

        let _ = fs::remove_dir_all(&root);
    }
}
