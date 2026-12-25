// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Web Clipper 最小权限独立鉴权态与浏览器扩展 ID 白名单持久化存储（G-23）。
//!
//! 安全不变量：
//! 1. `/clipper/*` 仅接受专属 `clipper_token`（与 4 档 MCP profile 令牌物理隔离）；
//! 2. 浏览器扩展 Origin 默认 **fail-closed**：白名单为空时拒绝所有 `chrome-extension://`、
//!    `moz-extension://`、`safari-web-extension://` 跨域访问（返回 HTTP 403），仅当扩展 ID
//!    显式登记后才精确反射该 Origin 与 CORS 头；
//! 3. 白名单持久化于 `app_data_dir/clipper-allowed-extensions.json`，经符号链接/重解析点校验与原子写入。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
};
use crate::commands::fs::write_atomic_physical_bytes;

use super::auth;

/// 应用数据目录下的浏览器扩展白名单配置文件名。
pub const CLIPPER_ALLOWED_EXTENSIONS_FILENAME: &str = "clipper-allowed-extensions.json";

/// 允许登记的最大浏览器扩展 ID 数量上限（防配置膨胀）。
pub const MAX_ALLOWED_CLIPPER_EXTENSIONS: usize = 64;

/// 可选编译期官方发布扩展 ID 常量列表（默认空 = 严格 fail-closed，须显式登记）。
pub const BUILTIN_ALLOWED_CLIPPER_EXTENSION_IDS: &[&str] = &[];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAllowedExtensions {
    version: u32,
    allowed_extension_ids: Vec<String>,
}

/// 校验扩展 ID 是否满足 `[A-Za-z0-9-]{16,64}`（拒绝路径分隔符、控制字符、过短/过长值）。
pub fn is_valid_extension_id(raw: &str) -> bool {
    (16..=64).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 规范化并校验浏览器扩展 ID（去首尾空白、统一 ASCII 小写）。
pub fn normalize_extension_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !is_valid_extension_id(trimmed) {
        return Err(
            "Invalid browser extension ID: expected 16-64 ASCII alphanumeric or '-' characters"
                .to_string(),
        );
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// 解析浏览器扩展 Origin（支持 `chrome-extension://`、`moz-extension://`、`safari-web-extension://`）。
///
/// 任何携带路径、端口、查询参数或非法扩展 ID 的 Origin 均返回 `None`。
pub fn parse_browser_extension_origin(origin: &str) -> Option<&str> {
    let (scheme, id) = origin.split_once("://")?;
    let ok_scheme = scheme.eq_ignore_ascii_case("chrome-extension")
        || scheme.eq_ignore_ascii_case("moz-extension")
        || scheme.eq_ignore_ascii_case("safari-web-extension");
    if ok_scheme && is_valid_extension_id(id) {
        Some(id)
    } else {
        None
    }
}

/// 浏览器扩展 ID 白名单存储（fail-closed：空列表拒绝所有浏览器扩展 Origin）。
pub struct ClipperExtensionAllowlist {
    ids: RwLock<Vec<String>>,
    persist_path: Option<PathBuf>,
    load_failed: std::sync::atomic::AtomicBool,
}

impl std::fmt::Debug for ClipperExtensionAllowlist {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.ids.read().unwrap_or_else(|e| e.into_inner()).len();
        f.debug_struct("ClipperExtensionAllowlist")
            .field("count", &count)
            .field("persisted", &self.persist_path.is_some())
            .finish()
    }
}

impl ClipperExtensionAllowlist {
    /// 创建纯内存空白名单（默认 fail-closed）。
    pub fn in_memory() -> Self {
        Self {
            ids: RwLock::new(Vec::new()),
            persist_path: None,
            load_failed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 创建预填扩展 ID 的纯内存白名单（测试与注入用；自动忽略非法条目并规范化去重）。
    pub fn in_memory_with_ids<I, S>(ids: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut normalized = Vec::new();
        for raw in ids {
            if let Ok(id) = normalize_extension_id(raw.as_ref()) {
                if !normalized.contains(&id) && normalized.len() < MAX_ALLOWED_CLIPPER_EXTENSIONS {
                    normalized.push(id);
                }
            }
        }
        normalized.sort();
        Self {
            ids: RwLock::new(normalized),
            persist_path: None,
            load_failed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 从 `app_data_dir/clipper-allowed-extensions.json` 加载白名单（缺失或损坏时 fail-closed 为空）。
    pub fn load_from_app_data_dir(app_data_dir: &Path) -> Self {
        Self::load_from_file(app_data_dir.join(CLIPPER_ALLOWED_EXTENSIONS_FILENAME))
    }

    /// 从指定文件路径加载白名单（拒绝符号链接/重解析点，缺失或损坏时 fail-closed 为空，且记录失败标记防止误覆写）。
    pub fn load_from_file(path: PathBuf) -> Self {
        let (loaded, failed) = match read_persisted_ids(&path) {
            Ok(ids) => (ids, false),
            Err(err) => {
                log::warn!("[clipper_auth] failed to load allowed extensions (fail-closed): {err}");
                (Vec::new(), true)
            }
        };
        Self {
            ids: RwLock::new(loaded),
            persist_path: Some(path),
            load_failed: std::sync::atomic::AtomicBool::new(failed),
        }
    }

    /// 返回最近一次磁盘加载是否失败（损坏/符号链接/权限错误）。
    pub fn is_load_failed(&self) -> bool {
        self.load_failed.load(std::sync::atomic::Ordering::Acquire)
    }

    /// 返回当前已登记扩展 ID 的有序快照。
    pub fn list(&self) -> Vec<String> {
        self.ids.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// 替换内存白名单快照（用于运行中服务端同步磁盘最新列表）。
    pub fn replace_ids(&self, raw_ids: Vec<String>) {
        let mut normalized = Vec::new();
        for raw in raw_ids {
            if let Ok(id) = normalize_extension_id(&raw) {
                if !normalized.contains(&id) && normalized.len() < MAX_ALLOWED_CLIPPER_EXTENSIONS {
                    normalized.push(id);
                }
            }
        }
        normalized.sort();
        *self.ids.write().unwrap_or_else(|e| e.into_inner()) = normalized;
    }

    /// 校验、新增并原子持久化一个扩展 ID。
    pub fn add_id(&self, raw_id: &str) -> Result<Vec<String>, String> {
        let id = normalize_extension_id(raw_id)?;
        let mut guard = self.ids.write().unwrap_or_else(|e| e.into_inner());
        if self.load_failed.load(std::sync::atomic::Ordering::Acquire) {
            return Err(
                "Refusing to modify clipper allowlist because existing file failed to load safely; inspect or repair clipper-allowed-extensions.json first".to_string(),
            );
        }
        let mut next = guard.clone();
        if !next.contains(&id) {
            if next.len() >= MAX_ALLOWED_CLIPPER_EXTENSIONS {
                return Err(format!(
                    "Allowed clipper extension limit reached (max {MAX_ALLOWED_CLIPPER_EXTENSIONS})"
                ));
            }
            next.push(id);
            next.sort();
        }
        if let Some(ref path) = self.persist_path {
            persist_ids_atomic(path, &next)?;
        }
        *guard = next.clone();
        Ok(next)
    }

    /// 校验、移除并原子持久化扩展 ID 列表。
    pub fn remove_id(&self, raw_id: &str) -> Result<Vec<String>, String> {
        let id = normalize_extension_id(raw_id)?;
        let mut guard = self.ids.write().unwrap_or_else(|e| e.into_inner());
        if self.load_failed.load(std::sync::atomic::Ordering::Acquire) {
            return Err(
                "Refusing to modify clipper allowlist because existing file failed to load safely; inspect or repair clipper-allowed-extensions.json first".to_string(),
            );
        }
        let mut next = guard.clone();
        next.retain(|item| item != &id);
        if let Some(ref path) = self.persist_path {
            persist_ids_atomic(path, &next)?;
        }
        *guard = next.clone();
        Ok(next)
    }

    /// 判断扩展 ID 是否已被授权（编译期官方 ID 或已登记白名单；两者皆空时严格返回 `false`）。
    pub fn is_allowed_id(&self, id: &str) -> bool {
        if !is_valid_extension_id(id) {
            return false;
        }
        if BUILTIN_ALLOWED_CLIPPER_EXTENSION_IDS
            .iter()
            .any(|builtin| builtin.eq_ignore_ascii_case(id))
        {
            return true;
        }
        let lower = id.to_ascii_lowercase();
        let guard = self.ids.read().unwrap_or_else(|e| e.into_inner());
        guard.iter().any(|allowed| allowed == &lower)
    }

    /// 判断浏览器扩展 `Origin` 头是否在白名单内。
    pub fn is_allowed_origin(&self, origin: &str) -> bool {
        parse_browser_extension_origin(origin).is_some_and(|id| self.is_allowed_id(id))
    }
}

fn check_no_symlink_target(path: &Path) -> Result<(), String> {
    let scope_root = path.parent();
    assert_no_symlink_or_reparse_in_scope(path, scope_root)?;
    if let Some(parent) = scope_root {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Refusing symlink/reparse parent directory for clipper allowlist: {}",
                    parent.display()
                ));
            }
        }
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing symlink/reparse or non-file clipper allowlist: {}",
                path.display()
            ));
        }
    }
    Ok(())
}

fn read_persisted_ids(path: &Path) -> Result<Vec<String>, String> {
    if !path.exists() && fs::symlink_metadata(path).is_err() {
        return Ok(Vec::new());
    }
    check_no_symlink_target(path)?;
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("failed to read clipper allowlist {}: {e}", path.display()))?;
    let parsed: PersistedAllowedExtensions = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid clipper allowlist JSON {}: {e}", path.display()))?;
    let mut normalized = Vec::new();
    for entry in parsed.allowed_extension_ids {
        if let Ok(id) = normalize_extension_id(&entry) {
            if !normalized.contains(&id) && normalized.len() < MAX_ALLOWED_CLIPPER_EXTENSIONS {
                normalized.push(id);
            }
        }
    }
    normalized.sort();
    Ok(normalized)
}

fn persist_ids_atomic(path: &Path, ids: &[String]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Refusing to write clipper allowlist under symlink/reparse directory: {}",
                    parent.display()
                ));
            }
        }
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "failed to create parent directory for clipper allowlist {}: {e}",
                parent.display()
            )
        })?;
    }
    check_no_symlink_target(path)?;
    let payload = PersistedAllowedExtensions {
        version: 1,
        allowed_extension_ids: ids.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("failed to serialize clipper allowlist: {e}"))?;
    write_atomic_physical_bytes(path, &bytes)
}

/// 运行期 Web Clipper 专属鉴权状态（持有独立令牌、可选轮换宽限令牌与扩展 ID 白名单）。
///
/// 安全不变量：
/// - 刻意不派生 `Serialize`，绝不直接透传给 WebView；
/// - 手动实现 `Debug` 脱敏全部令牌字段，防止日志泄漏凭据。
#[derive(Clone)]
pub struct ClipperLiveAuth {
    current_token: String,
    previous_token: Option<(String, Instant)>,
    allowlist: Arc<ClipperExtensionAllowlist>,
}

impl std::fmt::Debug for ClipperLiveAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipperLiveAuth")
            .field("current_token", &"<redacted>")
            .field(
                "has_previous_token",
                &self.previous_token.as_ref().map(|_| "<redacted>"),
            )
            .field("allowlist", &self.allowlist)
            .finish()
    }
}

impl ClipperLiveAuth {
    pub fn new(current_token: String, allowlist: Arc<ClipperExtensionAllowlist>) -> Self {
        Self {
            current_token,
            previous_token: None,
            allowlist,
        }
    }

    /// 校验 Web Clipper 请求的 Bearer 令牌：
    /// - `Some(false)`：命中当前专属 Clipper 令牌；
    /// - `Some(true)`：命中未过期的轮换宽限 Clipper 令牌；
    /// - `None`：拒绝（含空令牌、错误令牌或任意高权限 MCP profile 令牌）。
    pub fn verify_authorization(&self, auth_header: Option<&str>, now: Instant) -> Option<bool> {
        if auth::verify_clipper_authorization(auth_header, &self.current_token) {
            return Some(false);
        }
        if let Some((ref prev, expires_at)) = self.previous_token {
            if now < expires_at && auth::verify_clipper_authorization(auth_header, prev) {
                return Some(true);
            }
        }
        None
    }

    /// 原地热切换 Clipper 专属令牌并按需开启平滑宽限窗。
    pub fn rotate_token(&mut self, new_token: String, grace_secs: u64) {
        let prev = std::mem::replace(&mut self.current_token, new_token);
        self.previous_token = (grace_secs > 0 && !prev.trim().is_empty())
            .then(|| (prev, Instant::now() + Duration::from_secs(grace_secs)));
    }

    /// 停服或急停时立即清除宽限窗旧令牌。
    pub fn clear_grace(&mut self) {
        self.previous_token = None;
    }

    /// 判断浏览器扩展 Origin 是否在白名单内。
    pub fn is_origin_allowed(&self, origin: &str) -> bool {
        self.allowlist.is_allowed_origin(origin)
    }

    /// 同步运行期内存扩展 ID 白名单。
    pub fn replace_allowed_extensions(&self, ids: Vec<String>) {
        self.allowlist.replace_ids(ids);
    }
}

impl super::ServerState {
    /// 校验 `/clipper/*` 请求的最小权限专属 Bearer 头（拒绝全部 4 档 MCP profile 令牌；未配置时 fail-closed）。
    pub(in crate::mcp_server) fn authenticate_clipper(
        &self,
        auth_header: Option<&str>,
        now: Instant,
    ) -> Option<bool> {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .and_then(|overlay| overlay.clipper.as_ref())
            .and_then(|clipper| clipper.verify_authorization(auth_header, now))
    }

    /// 校验浏览器扩展 `Origin` 是否已在当前 Clipper 扩展白名单内（fail-closed）。
    pub(in crate::mcp_server) fn is_clipper_extension_origin_allowed(&self, origin: &str) -> bool {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .and_then(|overlay| overlay.clipper.as_ref())
            .is_some_and(|clipper| clipper.is_origin_allowed(origin))
    }

    /// 注入或更新 Web Clipper 专属令牌与浏览器扩展白名单（供启动与单测使用）。
    pub fn configure_clipper_auth(
        &self,
        clipper_token: String,
        allowlist: Arc<ClipperExtensionAllowlist>,
    ) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        let live = ClipperLiveAuth::new(clipper_token, allowlist);
        match *guard {
            Some(ref mut overlay) => overlay.clipper = Some(live),
            None => {
                *guard = Some(super::LiveTokenOverlay {
                    current: None,
                    previous: None,
                    clipper: Some(live),
                });
            }
        }
    }

    /// 运行中原地热切换 Web Clipper 专属令牌并开启平滑宽限窗（零停服、保留扩展白名单）。
    pub(super) fn rotate_clipper_token_in_place(&self, new_token: String, grace_secs: u64) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        match *guard {
            Some(ref mut overlay) => {
                if let Some(ref mut clipper) = overlay.clipper {
                    clipper.rotate_token(new_token, grace_secs);
                } else {
                    overlay.clipper = Some(ClipperLiveAuth::new(
                        new_token,
                        Arc::new(ClipperExtensionAllowlist::in_memory()),
                    ));
                }
            }
            None => {
                *guard = Some(super::LiveTokenOverlay {
                    current: None,
                    previous: None,
                    clipper: Some(ClipperLiveAuth::new(
                        new_token,
                        Arc::new(ClipperExtensionAllowlist::in_memory()),
                    )),
                });
            }
        }
    }

    /// 同步运行中服务端的 Web Clipper 浏览器扩展 ID 白名单。
    pub(super) fn sync_clipper_allowed_extensions(&self, ids: Vec<String>) {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref overlay) = *guard {
            if let Some(ref clipper) = overlay.clipper {
                clipper.replace_allowed_extensions(ids);
            }
        }
    }
}
