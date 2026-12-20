// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 文件系统作用域（FsScope）核心策略、运行时白名单状态与项目根目录校验。
//!
//! 职责：
//! - 纯策略函数 [`check`] 按固定 7 步优先级裁决任意绝对路径的读写权限；
//! - 进程级 [`AppDirs`]（`OnceLock`）与项目根/文件对话框授权状态（`Mutex`）支撑 [`assert_path`]；
//! - [`validate_project_root`] 拦截盘符根、UNC 共享根、家目录本体、系统目录、凭据目录、应用内部目录与符号链接/Junction。

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use crate::agent_gate_policy::{
    is_os_canonical_system_symlink, metadata_is_symlink_or_reparse_point,
    strip_trailing_entry_traversal,
};
use crate::mcp_server::trusted_workspaces::strip_verbatim_prefix;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Read,
    Write,
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Grant {
    OpenFile(PathBuf),
    SaveFile(PathBuf),
    DirSubtree(PathBuf),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AppDirs {
    pub app_data_dir: Option<PathBuf>,
    pub app_config_dir: Option<PathBuf>,
    pub app_local_data_dir: Option<PathBuf>,
    pub resource_dir: Option<PathBuf>,
    pub executable_dir: Option<PathBuf>,
    pub user_assets_root: Option<PathBuf>,
}

#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub(crate) struct ScopeConfig {
    pub project_roots: Vec<PathBuf>,
    pub user_assets_root: Option<PathBuf>,
    pub readonly_roots: Vec<PathBuf>,
    pub grants: Vec<Grant>,
    pub deny_roots: Vec<PathBuf>,
}

#[derive(Debug, Clone)]
enum ResolvedGrant {
    OpenFile(Vec<NormComponent>),
    SaveFile(Vec<NormComponent>),
    DirSubtree(Vec<NormComponent>),
}

#[derive(Debug, Clone)]
enum ResolvedDenyRoot {
    Resolved {
        raw: PathBuf,
        comps: Vec<NormComponent>,
    },
    Unresolvable(PathBuf),
}

#[derive(Debug, Clone)]
struct ResolvedUserAssets {
    raw: PathBuf,
    comps: Option<Vec<NormComponent>>,
    /// `true` 表示构建快照时目录已存在且已完成 `canonicalize` 解析；
    /// `false` 表示初始化时尚不存在或未能解析，后续在目录出现时安全刷新快照。
    resolved_existing: bool,
}

#[derive(Debug, Clone, Default)]
struct ResolvedScopeSnapshot {
    project_roots: Vec<Vec<NormComponent>>,
    user_assets: Option<ResolvedUserAssets>,
    readonly_roots: Vec<Vec<NormComponent>>,
    grants: Vec<ResolvedGrant>,
    deny_roots: Vec<ResolvedDenyRoot>,
}

#[derive(Debug, Default, Clone)]
struct ScopeState {
    project_roots: Vec<Vec<NormComponent>>,
    grants: Vec<ResolvedGrant>,
}

static APP_DIRS: OnceLock<AppDirs> = OnceLock::new();
static SCOPE_STATE: Mutex<ScopeState> = Mutex::new(ScopeState {
    project_roots: Vec::new(),
    grants: Vec::new(),
});
static SCOPE_SNAPSHOT: RwLock<Option<Arc<ResolvedScopeSnapshot>>> = RwLock::new(None);

/// 即使位于 `user_assets_root` 内也绝对禁止读写的安全真源文件名或内部目录名。
const USER_ASSETS_BLOCKED_NAMES: [&str; 8] = [
    "trusted-workspaces.json",
    "trusted-publishers.json",
    "app-state.json",
    "mcp-stdio-registry.json",
    ".rust-internal",
    "agent-gate-audit",
    "agent-gate-halt",
    ".git",
];

const SENSITIVE_CREDENTIAL_SEGMENTS: [&str; 9] = [
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".gemini",
    ".azure",
    ".docker",
    ".git-credentials",
    ".npmrc",
];

const WINDOWS_SYSTEM_DIRS: [&str; 9] = [
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "system volume information",
    "$recycle.bin",
    "recovery",
    "boot",
    "efi",
];

const POSIX_SYSTEM_DIRS: [&str; 19] = [
    "etc",
    "usr",
    "bin",
    "sbin",
    "lib",
    "lib64",
    "lib32",
    "libx32",
    "proc",
    "sys",
    "dev",
    "boot",
    "root",
    "system",
    "library",
    "applications",
    "cores",
    "run",
    "srv",
];

const POSIX_PROTECTED_VAR_SUBDIRS: [&str; 7] =
    ["log", "lib", "run", "db", "spool", "cache", "backups"];

#[derive(Debug, Clone, PartialEq, Eq)]
enum NormComponent {
    Prefix(String),
    Root,
    Normal(String),
}

fn lock_scope_state() -> std::sync::MutexGuard<'static, ScopeState> {
    SCOPE_STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn validate_raw_path(path: &Path) -> Result<PathBuf, ()> {
    if path.as_os_str().is_empty() {
        return Err(());
    }
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(());
    }
    if raw.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return Err(());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(());
    }
    if !path.is_absolute() {
        return Err(());
    }
    let clean = strip_verbatim_prefix(path);
    if !clean.is_absolute()
        || clean
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(());
    }
    Ok(strip_trailing_entry_traversal(&clean))
}

fn normalize_components(path: &Path) -> Result<Vec<NormComponent>, ()> {
    let clean = strip_verbatim_prefix(path);
    let mut out = Vec::new();
    for comp in clean.components() {
        match comp {
            Component::Prefix(prefix) => {
                if matches!(prefix.kind(), Prefix::DeviceNS(_) | Prefix::Verbatim(_)) {
                    return Err(());
                }
                let raw_prefix = prefix.as_os_str().to_string_lossy().replace('\\', "/");
                let normalized = if cfg!(windows) {
                    raw_prefix.to_lowercase()
                } else {
                    raw_prefix
                };
                out.push(NormComponent::Prefix(normalized));
            }
            Component::RootDir => out.push(NormComponent::Root),
            Component::CurDir => continue,
            Component::ParentDir => return Err(()),
            Component::Normal(seg) => {
                let text = seg.to_string_lossy();
                if cfg!(windows) && text.contains(':') {
                    return Err(());
                }
                let normalized = if cfg!(windows) {
                    text.to_lowercase()
                } else {
                    text.into_owned()
                };
                out.push(NormComponent::Normal(normalized));
            }
        }
    }
    Ok(out)
}

fn has_normal_component(comps: &[NormComponent]) -> bool {
    comps
        .iter()
        .any(|c| matches!(c, NormComponent::Normal(seg) if !seg.is_empty()))
}

fn is_components_prefix(root: &[NormComponent], candidate: &[NormComponent]) -> bool {
    !root.is_empty() && candidate.len() >= root.len() && candidate[..root.len()] == *root
}

/// 规范化路径并解析符号链接：
/// - 若路径本身存在，直接 `canonicalize`；
/// - 否则沿祖先链找到最近已存在节点并 `canonicalize`（若存在节点无法解析，或祖先链探测遇 `NotFound` 之外的错误，一律 fail-closed 拒绝），再回拼缺失后缀组件。
fn resolve_path_and_components(path: &Path) -> Result<(PathBuf, Vec<NormComponent>), ()> {
    let stripped = validate_raw_path(path)?;
    if let Ok(canon) = std::fs::canonicalize(&stripped) {
        let display = strip_trailing_entry_traversal(&strip_verbatim_prefix(&canon));
        let comps = normalize_components(&display)?;
        return Ok((display, comps));
    }

    let mut cursor = stripped.as_path();
    let mut missing_tail: Vec<OsString> = Vec::new();
    let mut resolved_base: Option<PathBuf> = None;

    loop {
        match std::fs::symlink_metadata(cursor) {
            Ok(_meta) => {
                // 安全不变量（STD-006）：对已存在祖先节点，若 canonicalize 失败（如悬空符号链接、权限不足或路径异常），
                // 必须 fail-closed 返回 Err(())，绝不可回退到未规范化的原始路径片段。
                let canon_anc = std::fs::canonicalize(cursor).map_err(|_| ())?;
                resolved_base = Some(strip_verbatim_prefix(&canon_anc));
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (cursor.file_name(), cursor.parent()) else {
                    break;
                };
                missing_tail.push(name.to_os_string());
                if parent.as_os_str().is_empty() {
                    break;
                }
                cursor = parent;
            }
            // 安全不变量（STD-006）：仅 ErrorKind::NotFound 允许继续向上回溯；PermissionDenied / 非法名称 / 其他 I/O 错误
            // 必须立即 fail-closed，防止在受阻子目录下隐藏的上层符号链接被跳过。
            Err(_) => return Err(()),
        }
    }

    let resolved_path = if let Some(mut base) = resolved_base {
        for seg in missing_tail.iter().rev() {
            base.push(seg);
        }
        strip_trailing_entry_traversal(&base)
    } else {
        stripped
    };

    let comps = normalize_components(&resolved_path)?;
    Ok((resolved_path, comps))
}

fn normalize_scope_entry(entry: &Path) -> Option<Vec<NormComponent>> {
    let (_, comps) = resolve_path_and_components(entry).ok()?;
    if has_normal_component(&comps) {
        Some(comps)
    } else {
        None
    }
}

fn cleaned_segment(seg: &str) -> &str {
    if cfg!(windows) {
        seg.trim_end_matches(['.', ' '])
    } else {
        seg
    }
}

fn path_hits_git_dir(comps: &[NormComponent]) -> bool {
    comps.iter().any(|comp| {
        matches!(
            comp,
            NormComponent::Normal(seg) if cleaned_segment(seg).eq_ignore_ascii_case(".git")
        )
    })
}

fn path_hits_trusted_publishers_file(comps: &[NormComponent]) -> bool {
    comps.iter().any(|comp| {
        matches!(
            comp,
            NormComponent::Normal(seg)
                if cleaned_segment(seg).eq_ignore_ascii_case("trusted-publishers.json")
        )
    })
}

fn rel_hits_blocked_security_truth(rel: &[NormComponent]) -> bool {
    rel.iter().any(|comp| {
        let NormComponent::Normal(seg) = comp else {
            return false;
        };
        let cleaned = cleaned_segment(seg);
        USER_ASSETS_BLOCKED_NAMES
            .iter()
            .any(|blocked| cleaned.eq_ignore_ascii_case(blocked))
    })
}

/// 纯策略裁决函数：按 7 步优先级验证 `path` 的 `access` 请求是否处于授权作用域内。
#[cfg(test)]
pub(crate) fn check(path: &Path, access: Access, cfg: &ScopeConfig) -> Result<(), String> {
    let denied = || Err(format!("FS_SCOPE_DENIED: '{}'", path.display()));

    // Step 1 & Step 2: 拒绝空/控制字节/相对路径/`..` 并规范化目标路径组件。
    let Ok((_, target_comps)) = resolve_path_and_components(path) else {
        return denied();
    };
    if target_comps.is_empty() {
        return denied();
    }

    // 纵深防御：禁止通过写入接口改写 `.git` 目录或技能发布者信任库 `trusted-publishers.json`。
    if matches!(access, Access::Write)
        && (path_hits_git_dir(&target_comps) || path_hits_trusted_publishers_file(&target_comps))
    {
        return denied();
    }

    // Step 3: user_assets_root 放行普通用户资产，同时绝对屏蔽安全真源文件名与内部目录。
    if let Some(assets_root) = cfg.user_assets_root.as_deref() {
        if let Some(assets_comps) = normalize_scope_entry(assets_root) {
            if is_components_prefix(&assets_comps, &target_comps) {
                let rel = &target_comps[assets_comps.len()..];
                if rel_hits_blocked_security_truth(rel) {
                    return denied();
                }
                return Ok(());
            }
        }
    }

    // Step 4: deny_roots（高于一切项目根与对话框授权；非空项若无法规范化必须 fail-closed）。
    for deny_root in &cfg.deny_roots {
        if deny_root.as_os_str().is_empty() {
            continue;
        }
        let Some(deny_comps) = normalize_scope_entry(deny_root) else {
            log::error!(
                "[fs_scope] failed to normalize deny_root '{}' (fail-closed)",
                deny_root.display()
            );
            return denied();
        };
        if is_components_prefix(&deny_comps, &target_comps) {
            return denied();
        }
    }

    // Step 5: 已注册项目根目录或显式文件/目录授权。
    for project_root in &cfg.project_roots {
        if let Some(proj_comps) = normalize_scope_entry(project_root) {
            if is_components_prefix(&proj_comps, &target_comps) {
                return Ok(());
            }
        }
    }

    for grant in &cfg.grants {
        match grant {
            Grant::OpenFile(file_path) => {
                if access == Access::Read {
                    if let Some(file_comps) = normalize_scope_entry(file_path) {
                        if target_comps == file_comps {
                            return Ok(());
                        }
                    }
                }
            }
            Grant::SaveFile(file_path) => {
                if let Some(file_comps) = normalize_scope_entry(file_path) {
                    if target_comps == file_comps {
                        return Ok(());
                    }
                }
            }
            Grant::DirSubtree(dir_path) => {
                if let Some(dir_comps) = normalize_scope_entry(dir_path) {
                    if is_components_prefix(&dir_comps, &target_comps) {
                        return Ok(());
                    }
                }
            }
        }
    }

    // Step 6: 只读应用资源/可执行目录（仅允许 Read）。
    if access == Access::Read {
        for ro_root in &cfg.readonly_roots {
            if let Some(ro_comps) = normalize_scope_entry(ro_root) {
                if is_components_prefix(&ro_comps, &target_comps) {
                    return Ok(());
                }
            }
        }
    }

    // Step 7: 默认拒绝。
    denied()
}

#[cfg(test)]
std::thread_local! {
    static TEST_STRICT_NO_TEMP_DIR: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static TEST_APP_DIRS_OVERRIDE: std::cell::RefCell<Option<AppDirs>> = const { std::cell::RefCell::new(None) };
}

/// 仅限单元测试在当前线程内临时关闭 `temp_dir()` 默认放行或覆盖 `AppDirs`（不污染全局 `OnceLock` 与并行测试线程）。
#[cfg(test)]
pub(crate) fn with_test_scope_override<R>(
    strict_no_temp_dir: bool,
    app_dirs_override: Option<AppDirs>,
    f: impl FnOnce() -> R,
) -> R {
    struct ResetGuard {
        prev_strict: bool,
        prev_dirs: Option<AppDirs>,
    }
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            TEST_STRICT_NO_TEMP_DIR.with(|c| c.set(self.prev_strict));
            TEST_APP_DIRS_OVERRIDE.with(|c| {
                *c.borrow_mut() = self.prev_dirs.take();
            });
        }
    }

    let prev_strict = TEST_STRICT_NO_TEMP_DIR.with(|c| c.replace(strict_no_temp_dir));
    let prev_dirs =
        TEST_APP_DIRS_OVERRIDE.with(|c| std::mem::replace(&mut *c.borrow_mut(), app_dirs_override));
    let _guard = ResetGuard {
        prev_strict,
        prev_dirs,
    };
    f()
}

fn resolve_user_assets(raw: &Path) -> Option<ResolvedUserAssets> {
    if raw.as_os_str().is_empty() {
        return None;
    }
    if let Ok(stripped) = validate_raw_path(raw) {
        if let Ok(canon) = std::fs::canonicalize(&stripped) {
            let display = strip_trailing_entry_traversal(&strip_verbatim_prefix(&canon));
            if let Ok(comps) = normalize_components(&display) {
                if has_normal_component(&comps) {
                    return Some(ResolvedUserAssets {
                        raw: raw.to_path_buf(),
                        comps: Some(comps),
                        resolved_existing: true,
                    });
                }
            }
        }
    }
    Some(ResolvedUserAssets {
        raw: raw.to_path_buf(),
        comps: normalize_scope_entry(raw),
        resolved_existing: false,
    })
}

fn build_scope_snapshot(
    app_dirs: &AppDirs,
    state: &ScopeState,
    #[allow(unused_variables)] include_temp_dir: bool,
) -> ResolvedScopeSnapshot {
    #[allow(unused_mut)]
    let mut project_roots = state.project_roots.clone();
    // 仅在 #[cfg(test)] 单元测试编译下临时放行 std::env::temp_dir()；非测试构建绝不全局放行。
    #[cfg(test)]
    if include_temp_dir {
        if let Some(temp_comps) = normalize_scope_entry(&std::env::temp_dir()) {
            project_roots.push(temp_comps);
        }
    }

    let mut deny_roots = Vec::new();
    for dir in [
        app_dirs.app_data_dir.as_deref(),
        app_dirs.app_config_dir.as_deref(),
        app_dirs.app_local_data_dir.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if dir.as_os_str().is_empty() {
            continue;
        }
        match normalize_scope_entry(dir) {
            Some(comps) => deny_roots.push(ResolvedDenyRoot::Resolved {
                raw: dir.to_path_buf(),
                comps,
            }),
            None => deny_roots.push(ResolvedDenyRoot::Unresolvable(dir.to_path_buf())),
        }
    }

    let mut readonly_roots = Vec::new();
    for dir in [
        app_dirs.executable_dir.as_deref(),
        app_dirs.resource_dir.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(comps) = normalize_scope_entry(dir) {
            readonly_roots.push(comps);
        }
    }

    let user_assets = app_dirs
        .user_assets_root
        .as_deref()
        .and_then(resolve_user_assets);

    ResolvedScopeSnapshot {
        project_roots,
        user_assets,
        readonly_roots,
        grants: state.grants.clone(),
        deny_roots,
    }
}

fn publish_global_snapshot_locked(state: &ScopeState) -> Arc<ResolvedScopeSnapshot> {
    let app_dirs = APP_DIRS.get().cloned().unwrap_or_default();
    let snap = Arc::new(build_scope_snapshot(&app_dirs, state, cfg!(test)));
    let mut slot = SCOPE_SNAPSHOT.write().unwrap_or_else(|e| e.into_inner());
    *slot = Some(Arc::clone(&snap));
    snap
}

fn current_global_snapshot() -> Arc<ResolvedScopeSnapshot> {
    {
        let slot = SCOPE_SNAPSHOT.read().unwrap_or_else(|e| e.into_inner());
        if let Some(snap) = slot.as_ref() {
            return Arc::clone(snap);
        }
    }
    let state = lock_scope_state();
    publish_global_snapshot_locked(&state)
}

fn current_effective_snapshot() -> Arc<ResolvedScopeSnapshot> {
    #[cfg(test)]
    {
        let strict_no_temp = TEST_STRICT_NO_TEMP_DIR.with(|c| c.get());
        let override_dirs = TEST_APP_DIRS_OVERRIDE.with(|c| c.borrow().clone());
        if strict_no_temp || override_dirs.is_some() {
            let app_dirs =
                override_dirs.unwrap_or_else(|| APP_DIRS.get().cloned().unwrap_or_default());
            let state = lock_scope_state();
            return Arc::new(build_scope_snapshot(&app_dirs, &state, !strict_no_temp));
        }
    }

    let snap = current_global_snapshot();
    if let Some(ua) = snap.user_assets.as_ref() {
        if !ua.resolved_existing {
            // 若初始化时尚不存在的 user_assets_root 后续已存在并可规范化，安全刷新全局快照。
            if let Ok(stripped) = validate_raw_path(&ua.raw) {
                if std::fs::canonicalize(&stripped).is_ok() {
                    let state = lock_scope_state();
                    return publish_global_snapshot_locked(&state);
                }
            }
        }
    }
    snap
}

fn check_with_snapshot(
    path: &Path,
    access: Access,
    snap: &ResolvedScopeSnapshot,
) -> Result<(), String> {
    let denied = || Err(format!("FS_SCOPE_DENIED: '{}'", path.display()));

    // Step 1 & Step 2: 拒绝空/控制字节/相对路径/`..` 并实时规范化目标路径组件（绝不缓存 target 符号链接解析）。
    let Ok((_, target_comps)) = resolve_path_and_components(path) else {
        return denied();
    };
    if target_comps.is_empty() {
        return denied();
    }

    // 纵深防御：禁止通过写入接口改写 `.git` 目录或技能发布者信任库 `trusted-publishers.json`。
    if matches!(access, Access::Write)
        && (path_hits_git_dir(&target_comps) || path_hits_trusted_publishers_file(&target_comps))
    {
        return denied();
    }

    // Step 3: user_assets_root 放行普通用户资产，同时绝对屏蔽安全真源文件名与内部目录。
    if let Some(ua) = snap.user_assets.as_ref() {
        let live_comps;
        let assets_comps = if ua.resolved_existing {
            ua.comps.as_deref()
        } else {
            live_comps = normalize_scope_entry(&ua.raw);
            live_comps.as_deref()
        };
        if let Some(assets_comps) = assets_comps {
            if is_components_prefix(assets_comps, &target_comps) {
                let rel = &target_comps[assets_comps.len()..];
                if rel_hits_blocked_security_truth(rel) {
                    return denied();
                }
                return Ok(());
            }
        }
    }

    // Step 4: deny_roots（高于一切项目根与对话框授权；非空项若无法规范化必须 fail-closed）。
    for deny_root in &snap.deny_roots {
        match deny_root {
            ResolvedDenyRoot::Resolved { comps, .. } => {
                if is_components_prefix(comps, &target_comps) {
                    return denied();
                }
            }
            ResolvedDenyRoot::Unresolvable(raw) => {
                log::error!(
                    "[fs_scope] failed to normalize deny_root '{}' (fail-closed)",
                    raw.display()
                );
                return denied();
            }
        }
    }

    // Step 5: 已注册项目根目录或显式文件/目录授权。
    for proj_comps in &snap.project_roots {
        if is_components_prefix(proj_comps, &target_comps) {
            return Ok(());
        }
    }

    for grant in &snap.grants {
        match grant {
            ResolvedGrant::OpenFile(file_comps) => {
                if access == Access::Read && target_comps == *file_comps {
                    return Ok(());
                }
            }
            ResolvedGrant::SaveFile(file_comps) => {
                if target_comps == *file_comps {
                    return Ok(());
                }
            }
            ResolvedGrant::DirSubtree(dir_comps) => {
                if is_components_prefix(dir_comps, &target_comps) {
                    return Ok(());
                }
            }
        }
    }

    // Step 6: 只读应用资源/可执行目录（仅允许 Read）。
    if access == Access::Read {
        for ro_comps in &snap.readonly_roots {
            if is_components_prefix(ro_comps, &target_comps) {
                return Ok(());
            }
        }
    }

    // Step 7: 默认拒绝。
    denied()
}

/// 初始化应用受保护目录与只读目录配置（仅在 Tauri `setup` 写入一次）。
pub(crate) fn init_app_dirs(dirs: AppDirs) {
    let _ = APP_DIRS.set(dirs);
    let state = lock_scope_state();
    let _ = publish_global_snapshot_locked(&state);
}

/// 按当前运行时作用域状态校验路径访问权限。
pub(crate) fn assert_path(path: &Path, access: Access) -> Result<(), String> {
    crate::app_lock::require_unlocked()?;
    #[cfg(not(test))]
    if APP_DIRS.get().is_none() {
        return Err(format!(
            "FS_SCOPE_DENIED: app directory boundaries not initialized for '{}'",
            path.display()
        ));
    }
    let snap = current_effective_snapshot();
    check_with_snapshot(path, access, &snap)
}

#[derive(Clone, Copy)]
enum GrantTargetKind {
    File,
    Dir,
}

fn normalize_grant_target(
    path: &Path,
    kind: GrantTargetKind,
) -> Result<(PathBuf, Vec<NormComponent>), String> {
    let denied = || format!("FS_SCOPE_DENIED: '{}'", path.display());
    let (normalized, comps) = resolve_path_and_components(path).map_err(|()| denied())?;
    if !has_normal_component(&comps) {
        return Err(denied());
    }
    match std::fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta)
                && !is_os_canonical_system_symlink(&normalized)
            {
                return Err(denied());
            }
            match kind {
                GrantTargetKind::File if meta.is_dir() => return Err(denied()),
                GrantTargetKind::Dir if !meta.is_dir() => return Err(denied()),
                _ => {}
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err(denied()),
    }
    Ok((normalized, comps))
}

fn push_unique_grant(grants: &mut Vec<ResolvedGrant>, new_grant: ResolvedGrant) -> bool {
    let already_present = grants.iter().any(|existing| match (existing, &new_grant) {
        (ResolvedGrant::OpenFile(a), ResolvedGrant::OpenFile(b))
        | (ResolvedGrant::SaveFile(a), ResolvedGrant::SaveFile(b))
        | (ResolvedGrant::DirSubtree(a), ResolvedGrant::DirSubtree(b)) => a == b,
        _ => false,
    });
    if !already_present {
        grants.push(new_grant);
        true
    } else {
        false
    }
}

/// 校验并注册项目根目录至内存作用域白名单（按归一化组件去重）。
pub(crate) fn register_project_root(root: &Path) -> Result<(), String> {
    validate_project_root(root)?;
    let (_, comps) = resolve_path_and_components(root)
        .map_err(|()| format!("FS_SCOPE_DENIED: invalid project root '{}'", root.display()))?;
    if !has_normal_component(&comps) {
        return Err(format!(
            "FS_SCOPE_DENIED: invalid project root '{}'",
            root.display()
        ));
    }
    let mut state = lock_scope_state();
    let already_present = state
        .project_roots
        .iter()
        .any(|existing| existing == &comps);
    if !already_present {
        state.project_roots.push(comps);
        let _ = publish_global_snapshot_locked(&state);
    }
    Ok(())
}

/// 授予单个打开文件的精确只读权限。
pub(crate) fn grant_open_file(path: &Path) -> Result<(), String> {
    let (_, comps) = normalize_grant_target(path, GrantTargetKind::File)?;
    let mut state = lock_scope_state();
    if push_unique_grant(&mut state.grants, ResolvedGrant::OpenFile(comps)) {
        let _ = publish_global_snapshot_locked(&state);
    }
    Ok(())
}

/// 授予单个保存文件的精确读写权限（绝不放行父目录或同级文件）。
pub(crate) fn grant_save_file(path: &Path) -> Result<(), String> {
    let (_, comps) = normalize_grant_target(path, GrantTargetKind::File)?;
    let mut state = lock_scope_state();
    if push_unique_grant(&mut state.grants, ResolvedGrant::SaveFile(comps)) {
        let _ = publish_global_snapshot_locked(&state);
    }
    Ok(())
}

/// 授予选定目录子树的读写权限。
pub(crate) fn grant_dir_subtree(dir: &Path) -> Result<(), String> {
    let (_, comps) = normalize_grant_target(dir, GrantTargetKind::Dir)?;
    let mut state = lock_scope_state();
    if push_unique_grant(&mut state.grants, ResolvedGrant::DirSubtree(comps)) {
        let _ = publish_global_snapshot_locked(&state);
    }
    Ok(())
}

fn home_dir_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for key in ["HOME", "USERPROFILE"] {
        if let Some(val) = std::env::var_os(key) {
            if !val.is_empty() {
                out.push(PathBuf::from(val));
            }
        }
    }
    #[cfg(windows)]
    if let (Some(drive), Some(path)) = (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH"))
    {
        if !drive.is_empty() && !path.is_empty() {
            let mut combined = drive;
            combined.push(path);
            out.push(PathBuf::from(combined));
        }
    }
    out
}

fn is_exact_home_or_users_root(comps: &[NormComponent]) -> bool {
    if home_dir_candidates()
        .iter()
        .filter_map(|p| normalize_scope_entry(p))
        .any(|home_comps| comps == home_comps.as_slice())
    {
        return true;
    }

    match comps {
        [NormComponent::Prefix(_), NormComponent::Root, NormComponent::Normal(first)] => {
            first.eq_ignore_ascii_case("users")
        }
        [NormComponent::Root, NormComponent::Normal(first)] => {
            first.eq_ignore_ascii_case("users") || first.eq_ignore_ascii_case("home")
        }
        _ => false,
    }
}

fn assert_not_credential_dir(comps: &[NormComponent], raw_root: &Path) -> Result<(), String> {
    for (idx, comp) in comps.iter().enumerate() {
        let NormComponent::Normal(seg) = comp else {
            continue;
        };
        let lower = seg.to_ascii_lowercase();
        if SENSITIVE_CREDENTIAL_SEGMENTS.contains(&lower.as_str()) {
            return Err(format!(
                "FS_SCOPE_DENIED: refusing credential directory '{seg}' as project root '{}'",
                raw_root.display()
            ));
        }
        if lower == ".config" {
            if let Some(NormComponent::Normal(next)) = comps.get(idx + 1) {
                let next_lower = next.to_ascii_lowercase();
                if matches!(next_lower.as_str(), "gh" | "gcloud" | "op") {
                    return Err(format!(
                        "FS_SCOPE_DENIED: refusing credential directory '.config/{next}' as project root '{}'",
                        raw_root.display()
                    ));
                }
            }
        }
    }
    Ok(())
}

fn assert_not_os_system_dir(comps: &[NormComponent], raw_root: &Path) -> Result<(), String> {
    if matches!(comps.first(), Some(NormComponent::Prefix(_)))
        && matches!(comps.get(1), Some(NormComponent::Root))
    {
        if let Some(NormComponent::Normal(first)) = comps.get(2) {
            let lower = first.to_ascii_lowercase();
            if WINDOWS_SYSTEM_DIRS.contains(&lower.as_str()) {
                return Err(format!(
                    "FS_SCOPE_DENIED: refusing Windows OS directory '{first}' as project root '{}'",
                    raw_root.display()
                ));
            }
        }
        for key in ["SystemRoot", "WINDIR"] {
            if let Some(val) = std::env::var_os(key).filter(|v| !v.is_empty()) {
                if let Some(sys_comps) = normalize_scope_entry(Path::new(&val)) {
                    if is_components_prefix(&sys_comps, comps) {
                        return Err(format!(
                            "FS_SCOPE_DENIED: refusing SystemRoot directory as project root '{}'",
                            raw_root.display()
                        ));
                    }
                }
            }
        }
    }

    if matches!(comps.first(), Some(NormComponent::Root)) {
        if let Some(NormComponent::Normal(first)) = comps.get(1) {
            let first_lower = first.to_ascii_lowercase();
            if POSIX_SYSTEM_DIRS.contains(&first_lower.as_str()) {
                return Err(format!(
                    "FS_SCOPE_DENIED: refusing OS directory '/{first}' as project root '{}'",
                    raw_root.display()
                ));
            }
            if first_lower == "var" {
                match comps.get(2) {
                    None => {
                        return Err(format!(
                            "FS_SCOPE_DENIED: refusing OS directory '/var' as project root '{}'",
                            raw_root.display()
                        ));
                    }
                    Some(NormComponent::Normal(second))
                        if POSIX_PROTECTED_VAR_SUBDIRS
                            .contains(&second.to_ascii_lowercase().as_str()) =>
                    {
                        return Err(format!(
                            "FS_SCOPE_DENIED: refusing OS directory '/var/{second}' as project root '{}'",
                            raw_root.display()
                        ));
                    }
                    _ => {}
                }
            }
            if first_lower == "private" {
                match comps.get(2) {
                    None => {
                        return Err(format!(
                            "FS_SCOPE_DENIED: refusing OS directory '/private' as project root '{}'",
                            raw_root.display()
                        ));
                    }
                    Some(NormComponent::Normal(second)) => {
                        let second_lower = second.to_ascii_lowercase();
                        if second_lower == "etc" {
                            return Err(format!(
                                "FS_SCOPE_DENIED: refusing OS directory '/private/etc' as project root '{}'",
                                raw_root.display()
                            ));
                        }
                        if second_lower == "var" {
                            match comps.get(3) {
                                None => {
                                    return Err(format!(
                                        "FS_SCOPE_DENIED: refusing OS directory '/private/var' as project root '{}'",
                                        raw_root.display()
                                    ));
                                }
                                Some(NormComponent::Normal(third))
                                    if POSIX_PROTECTED_VAR_SUBDIRS
                                        .contains(&third.to_ascii_lowercase().as_str()) =>
                                {
                                    return Err(format!(
                                        "FS_SCOPE_DENIED: refusing OS directory '/private/var/{third}' as project root '{}'",
                                        raw_root.display()
                                    ));
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(())
}

fn assert_no_app_dirs_conflict(
    comps: &[NormComponent],
    app_dirs: Option<&AppDirs>,
    raw_root: &Path,
) -> Result<(), String> {
    let Some(dirs) = app_dirs else {
        return Ok(());
    };
    let protected_dirs = [
        dirs.app_data_dir.as_deref(),
        dirs.app_config_dir.as_deref(),
        dirs.app_local_data_dir.as_deref(),
        dirs.resource_dir.as_deref(),
        dirs.executable_dir.as_deref(),
        dirs.user_assets_root.as_deref(),
    ];
    for protected in protected_dirs.into_iter().flatten() {
        if protected.as_os_str().is_empty() {
            continue;
        }
        let Some(protected_comps) = normalize_scope_entry(protected) else {
            return Err(format!(
                "FS_SCOPE_DENIED: failed to normalize protected application directory '{}'",
                protected.display()
            ));
        };
        if is_components_prefix(&protected_comps, comps)
            || is_components_prefix(comps, &protected_comps)
        {
            return Err(format!(
                "FS_SCOPE_DENIED: project root '{}' conflicts with protected application directory '{}'",
                raw_root.display(),
                protected.display()
            ));
        }
    }
    Ok(())
}

fn check_root_components_policy(
    comps: &[NormComponent],
    app_dirs: Option<&AppDirs>,
    raw_root: &Path,
) -> Result<(), String> {
    if !has_normal_component(comps) {
        return Err(format!(
            "FS_SCOPE_DENIED: refusing filesystem, drive, or UNC share root as project root '{}'",
            raw_root.display()
        ));
    }
    if is_exact_home_or_users_root(comps) {
        return Err(format!(
            "FS_SCOPE_DENIED: refusing home directory itself as project root '{}'",
            raw_root.display()
        ));
    }
    assert_not_os_system_dir(comps, raw_root)?;
    assert_not_credential_dir(comps, raw_root)?;
    assert_no_app_dirs_conflict(comps, app_dirs, raw_root)?;
    Ok(())
}

/// 纯项目根目录校验（允许注入测试用 `AppDirs`，避免污染全局 `OnceLock`）。
pub(crate) fn validate_project_root_with_app_dirs(
    root: &Path,
    app_dirs: Option<&AppDirs>,
) -> Result<(), String> {
    let stripped = validate_raw_path(root).map_err(|()| {
        format!(
            "FS_SCOPE_DENIED: invalid project root path '{}'",
            root.display()
        )
    })?;
    let raw_comps = normalize_components(&stripped).map_err(|()| {
        format!(
            "FS_SCOPE_DENIED: unsupported project root path '{}'",
            root.display()
        )
    })?;
    check_root_components_policy(&raw_comps, app_dirs, root)?;

    let mut cur = PathBuf::new();
    let mut ancestor_missing = false;
    for comp in stripped.components() {
        match comp {
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err(format!(
                    "FS_SCOPE_DENIED: traversal component in project root '{}'",
                    root.display()
                ));
            }
            Component::Normal(seg) => {
                cur.push(seg);
                if ancestor_missing {
                    continue;
                }
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if is_os_canonical_system_symlink(&cur) {
                            continue;
                        }
                        if metadata_is_symlink_or_reparse_point(&meta) {
                            return Err(format!(
                                "FS_SCOPE_DENIED: symlink or reparse point rejected in project root '{}'",
                                cur.display()
                            ));
                        }
                        if !meta.is_dir() {
                            return Err(format!(
                                "FS_SCOPE_DENIED: project root must be a directory: '{}'",
                                cur.display()
                            ));
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        ancestor_missing = true;
                    }
                    Err(e) => {
                        return Err(format!(
                            "FS_SCOPE_DENIED: failed to inspect project root '{}': {e}",
                            cur.display()
                        ));
                    }
                }
            }
        }
    }

    let (_, canon_comps) = resolve_path_and_components(&stripped).map_err(|()| {
        format!(
            "FS_SCOPE_DENIED: failed to resolve project root '{}'",
            root.display()
        )
    })?;
    check_root_components_policy(&canon_comps, app_dirs, root)?;

    Ok(())
}

/// 校验项目根目录是否合法且安全（使用进程初始化的 `AppDirs`）。
pub(crate) fn validate_project_root(root: &Path) -> Result<(), String> {
    #[cfg(test)]
    {
        if let Some(override_dirs) = TEST_APP_DIRS_OVERRIDE.with(|c| c.borrow().clone()) {
            return validate_project_root_with_app_dirs(root, Some(&override_dirs));
        }
    }
    validate_project_root_with_app_dirs(root, APP_DIRS.get())
}

/// 校验待登记为可信工作区的候选路径（独立于已授权项目根之外，屏蔽系统目录、凭据目录、受保护应用目录与 `.git`）。
pub(crate) fn assert_safe_workspace_root_candidate(path: &Path) -> Result<(), String> {
    validate_project_root(path)?;
    let (_, comps) = resolve_path_and_components(path).map_err(|()| {
        format!(
            "FS_SCOPE_DENIED: invalid workspace root '{}'",
            path.display()
        )
    })?;
    if path_hits_git_dir(&comps) || rel_hits_blocked_security_truth(&comps) {
        return Err(format!(
            "FS_SCOPE_DENIED: refusing internal or .git directory as workspace root '{}'",
            path.display()
        ));
    }
    let snap = current_effective_snapshot();
    for deny in &snap.deny_roots {
        match deny {
            ResolvedDenyRoot::Resolved {
                raw,
                comps: deny_comps,
            } => {
                if is_components_prefix(deny_comps, &comps)
                    || is_components_prefix(&comps, deny_comps)
                {
                    return Err(format!(
                        "FS_SCOPE_DENIED: workspace root '{}' conflicts with protected directory '{}'",
                        path.display(),
                        raw.display()
                    ));
                }
            }
            ResolvedDenyRoot::Unresolvable(raw) => {
                return Err(format!(
                    "FS_SCOPE_DENIED: failed to normalize protected directory '{}'",
                    raw.display()
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-fs-scope-{prefix}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn create_dir_link(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    fn assert_denied(res: Result<(), String>) {
        let err = res.expect_err("expected FS_SCOPE_DENIED");
        assert!(
            err.starts_with("FS_SCOPE_DENIED: "),
            "unexpected error format: {err}"
        );
    }

    #[test]
    fn check_step1_rejects_empty_control_relative_and_traversal() {
        let tmp = TempDir::new("step1");
        let cfg = ScopeConfig {
            project_roots: vec![tmp.path().to_path_buf()],
            ..Default::default()
        };

        for bad in ["", "   ", "relative/file.md", "./here.md", "../escape.md"] {
            assert_denied(check(Path::new(bad), Access::Read, &cfg));
            assert_denied(check(Path::new(bad), Access::Write, &cfg));
        }

        let nul_path = format!("{}\\a\0b.md", tmp.path().display());
        let ctrl_path = format!("{}\\a\nb.md", tmp.path().display());
        let dotdot_escape = tmp.path().join("..").join("outside.md");
        let dotdot_nested = tmp.path().join("sub").join("..").join("ok.md");

        for bad_path in [
            PathBuf::from(nul_path),
            PathBuf::from(ctrl_path),
            dotdot_escape,
            dotdot_nested,
        ] {
            assert_denied(check(&bad_path, Access::Read, &cfg));
        }

        #[cfg(windows)]
        {
            let verbatim_dotdot =
                PathBuf::from(format!(r"\\?\{}\..\outside.md", tmp.path().display()));
            assert_denied(check(&verbatim_dotdot, Access::Read, &cfg));
            assert_denied(check(Path::new("C:relative.md"), Access::Read, &cfg));
            assert_denied(check(Path::new(r"\\.\C:\work\file.md"), Access::Read, &cfg));
        }
    }

    #[test]
    fn check_step2_handles_case_slashes_prefix_boundaries_nonexistent_and_empty_cfg() {
        let tmp = TempDir::new("step2");
        let proj = tmp.path().join("Book");
        fs::create_dir_all(&proj).unwrap();

        let cfg = ScopeConfig {
            project_roots: vec![
                PathBuf::from(""),
                PathBuf::from(if cfg!(windows) { r"C:\" } else { "/" }),
                proj.clone(),
            ],
            user_assets_root: Some(PathBuf::from("")),
            readonly_roots: vec![PathBuf::from("")],
            grants: vec![Grant::DirSubtree(PathBuf::from(""))],
            deny_roots: vec![PathBuf::from("")],
        };

        // Empty or filesystem-root entries in ScopeConfig must never allow unrelated paths.
        let outside = tmp.path().join("Book-evil").join("secret.md");
        assert_denied(check(&outside, Access::Read, &cfg));
        let sibling = tmp.path().join("Book2").join("secret.md");
        assert_denied(check(&sibling, Access::Read, &cfg));

        // Nonexistent nested target under existing project root resolves via nearest ancestor.
        let nested_new = proj.join("new_dir").join("sub").join("chapter1.md");
        assert!(check(&nested_new, Access::Write, &cfg).is_ok());

        #[cfg(windows)]
        {
            let slash_variant = PathBuf::from(nested_new.to_string_lossy().replace('\\', "/"));
            assert!(check(&slash_variant, Access::Read, &cfg).is_ok());

            let upper_variant = PathBuf::from(nested_new.to_string_lossy().to_uppercase());
            assert!(check(&upper_variant, Access::Write, &cfg).is_ok());

            let verbatim_variant = PathBuf::from(format!(r"\\?\{}", nested_new.display()));
            assert!(check(&verbatim_variant, Access::Read, &cfg).is_ok());

            let synthetic_root = PathBuf::from(r"C:\Users\Alice\MyBook");
            let synthetic_cfg = ScopeConfig {
                project_roots: vec![synthetic_root],
                ..Default::default()
            };
            assert!(check(
                Path::new("c:/users/alice/mybook/QM/ch1.md"),
                Access::Write,
                &synthetic_cfg
            )
            .is_ok());
            assert_denied(check(
                Path::new(r"C:\Users\Alice\MyBookEvil\QM\ch1.md"),
                Access::Read,
                &synthetic_cfg,
            ));
        }
    }

    #[test]
    fn check_step2_rejects_symlink_and_junction_escapes() {
        let tmp = TempDir::new("symlink");
        let proj = tmp.path().join("proj");
        let outside = tmp.path().join("outside");
        let missing_outside = tmp.path().join("missing_outside");
        fs::create_dir_all(&proj).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, "top secret").unwrap();

        let escape_link = proj.join("escape");
        assert!(
            create_dir_link(&escape_link, &outside),
            "must create directory junction/symlink for escape test"
        );
        let dangling_link = proj.join("dangling");
        assert!(
            create_dir_link(&dangling_link, &missing_outside),
            "must create dangling directory junction/symlink for escape test"
        );

        let cfg = ScopeConfig {
            project_roots: vec![proj.clone()],
            ..Default::default()
        };

        assert_denied(check(&escape_link.join("secret.txt"), Access::Read, &cfg));
        assert_denied(check(
            &escape_link.join("new_sub").join("pwn.txt"),
            Access::Write,
            &cfg,
        ));
        assert_denied(check(&dangling_link.join("pwn.txt"), Access::Write, &cfg));

        // Unix 上反斜杠是合法文件名字符，不构成路径末尾分隔符。
        #[cfg(windows)]
        let suffixes: &[&str] = &["", "/", "\\", "/.", "\\."];
        #[cfg(not(windows))]
        let suffixes: &[&str] = &["", "/", "/."];
        for suffix in suffixes {
            let suffixed = PathBuf::from(format!("{}{suffix}", escape_link.display()));
            assert_denied(check(&suffixed, Access::Read, &cfg));
        }
    }

    #[test]
    fn check_step3_and_step4_user_assets_and_deny_roots_precedence() {
        let tmp = TempDir::new("step34");
        let app_data = tmp.path().join("app_data");
        let app_config = tmp.path().join("app_config");
        let app_local = tmp.path().join("app_local");
        let user_assets = app_data.join(".niko-buddy").join("user-assets");
        fs::create_dir_all(&user_assets).unwrap();
        fs::create_dir_all(&app_config).unwrap();
        fs::create_dir_all(&app_local).unwrap();

        let cfg = ScopeConfig {
            project_roots: vec![app_local.clone()],
            user_assets_root: Some(user_assets.clone()),
            readonly_roots: vec![app_data.clone()],
            grants: vec![
                Grant::DirSubtree(app_data.clone()),
                Grant::SaveFile(app_data.join("app-state.json")),
                Grant::OpenFile(app_config.join("secret.json")),
            ],
            deny_roots: vec![app_data.clone(), app_config.clone(), app_local.clone()],
        };

        // Step 3: ordinary assets under user_assets_root are allowed even inside app_data_dir.
        assert!(check(&user_assets.join("cover.png"), Access::Read, &cfg).is_ok());
        assert!(check(
            &user_assets.join("nested").join("bg.jpg"),
            Access::Write,
            &cfg
        )
        .is_ok());

        // Step 3: internal security truth files/dirs remain blocked inside user_assets_root.
        for blocked in [
            user_assets.join("trusted-workspaces.json"),
            user_assets.join("app-state.json"),
            user_assets.join("mcp-stdio-registry.json"),
            user_assets
                .join(".rust-internal")
                .join("mcp-stdio-registry.json"),
            user_assets.join("agent-gate-audit").join("audit.jsonl"),
            user_assets.join("agent-gate-halt").join("halt.json"),
        ] {
            assert_denied(check(&blocked, Access::Read, &cfg));
            assert_denied(check(&blocked, Access::Write, &cfg));
        }
        #[cfg(windows)]
        {
            assert_denied(check(
                &user_assets.join("app-state.json."),
                Access::Write,
                &cfg,
            ));
        }

        // Prefix spoofing near user_assets_root hits Step 4 deny_roots.
        let spoof_assets = app_data
            .join(".niko-buddy")
            .join("user-assets-evil")
            .join("a.png");
        assert_denied(check(&spoof_assets, Access::Read, &cfg));

        // Step 4: deny_roots overrides grants, project_roots, and readonly_roots.
        for denied_path in [
            app_data.join("app-state.json"),
            app_data.join("trusted-workspaces.json"),
            app_data.join("other").join("data.bin"),
            app_config.join("secret.json"),
            app_config
                .join(".rust-internal")
                .join("mcp-stdio-registry.json"),
            app_local.join("cache.db"),
        ] {
            assert_denied(check(&denied_path, Access::Read, &cfg));
            assert_denied(check(&denied_path, Access::Write, &cfg));
        }
    }

    #[test]
    fn check_step5_step6_step7_grants_readonly_and_default_deny() {
        let tmp = TempDir::new("step567");
        let open_dir = tmp.path().join("imports");
        let save_dir = tmp.path().join("exports");
        let sub_dir = tmp.path().join("subtree");
        let ro_exec = tmp.path().join("bin");
        let ro_res = tmp.path().join("resources");
        let unlisted = tmp.path().join("unlisted");
        fs::create_dir_all(&open_dir).unwrap();
        fs::create_dir_all(&save_dir).unwrap();
        fs::create_dir_all(&sub_dir).unwrap();
        fs::create_dir_all(&ro_exec).unwrap();
        fs::create_dir_all(&ro_res).unwrap();
        fs::create_dir_all(&unlisted).unwrap();

        let open_file = open_dir.join("source.txt");
        let open_sibling = open_dir.join("other.txt");
        let save_file = save_dir.join("output.epub");
        let save_sibling = save_dir.join("other.epub");
        let sub_nested = sub_dir.join("nested").join("item.md");

        let cfg = ScopeConfig {
            grants: vec![
                Grant::OpenFile(open_file.clone()),
                Grant::SaveFile(save_file.clone()),
                Grant::DirSubtree(sub_dir.clone()),
            ],
            readonly_roots: vec![ro_exec.clone(), ro_res.clone()],
            ..Default::default()
        };

        // OpenFile: exact file Read only.
        assert!(check(&open_file, Access::Read, &cfg).is_ok());
        assert_denied(check(&open_file, Access::Write, &cfg));
        assert_denied(check(&open_sibling, Access::Read, &cfg));
        assert_denied(check(&open_dir, Access::Read, &cfg));

        // SaveFile: exact file Read+Write only, never parent or sibling or child.
        assert!(check(&save_file, Access::Read, &cfg).is_ok());
        assert!(check(&save_file, Access::Write, &cfg).is_ok());
        assert_denied(check(&save_sibling, Access::Read, &cfg));
        assert_denied(check(&save_sibling, Access::Write, &cfg));
        assert_denied(check(&save_dir, Access::Read, &cfg));
        assert_denied(check(&save_dir, Access::Write, &cfg));
        assert_denied(check(&save_file.join("child"), Access::Write, &cfg));

        // DirSubtree: subtree Read+Write, never parent or sibling.
        assert!(check(&sub_dir, Access::Read, &cfg).is_ok());
        assert!(check(&sub_nested, Access::Read, &cfg).is_ok());
        assert!(check(&sub_nested, Access::Write, &cfg).is_ok());
        assert_denied(check(tmp.path(), Access::Read, &cfg));

        // Step 6: readonly_roots allow Read only.
        assert!(check(&ro_exec.join("helper.exe"), Access::Read, &cfg).is_ok());
        assert!(check(&ro_res.join("pdfium.dll"), Access::Read, &cfg).is_ok());
        assert_denied(check(&ro_exec.join("helper.exe"), Access::Write, &cfg));
        assert_denied(check(&ro_res.join("pdfium.dll"), Access::Write, &cfg));

        // Step 7: default deny.
        assert_denied(check(&unlisted.join("file.md"), Access::Read, &cfg));
        assert_denied(check(&unlisted.join("file.md"), Access::Write, &cfg));
    }

    #[test]
    fn validate_project_root_enforces_safety_and_app_dirs_boundaries() {
        let tmp = TempDir::new("validate");
        let valid_existing = tmp.path().join("MyNovel");
        let valid_uncreated = tmp.path().join("FutureNovel");
        fs::create_dir_all(&valid_existing).unwrap();
        assert!(validate_project_root_with_app_dirs(&valid_existing, None).is_ok());
        assert!(validate_project_root_with_app_dirs(&valid_uncreated, None).is_ok());

        // Basic invalid syntax & roots.
        for bad in ["", "   ", "relative/book", "./book", "../book"] {
            assert!(validate_project_root_with_app_dirs(Path::new(bad), None).is_err());
        }

        #[cfg(windows)]
        for bad in [
            r"C:\",
            "C:/",
            r"\\?\C:\",
            r"\\server\share",
            r"C:\Windows",
            r"C:\Windows\System32",
            r"C:\Program Files\MyBook",
            r"C:\Program Files (x86)\MyBook",
            r"C:\ProgramData\MyBook",
            r"C:\Users\alice\.ssh",
            r"C:\Users\alice\.gnupg\keys",
            r"C:\Users\alice\.aws",
            r"C:\Users\alice\.kube",
            r"C:\Users\alice\.gemini",
            r"C:\Users\alice\.config\gh",
        ] {
            assert!(
                validate_project_root_with_app_dirs(Path::new(bad), None).is_err(),
                "must reject {bad}"
            );
        }

        #[cfg(not(windows))]
        for bad in [
            "/",
            "/System",
            "/usr",
            "/usr/local",
            "/bin",
            "/sbin",
            "/etc",
            "/Library",
            "/var",
            "/private/etc",
            "/home/alice/.ssh",
            "/home/alice/.gnupg",
            "/home/alice/.aws",
            "/home/alice/.kube",
            "/home/alice/.gemini",
            "/home/alice/.config/gh",
        ] {
            assert!(
                validate_project_root_with_app_dirs(Path::new(bad), None).is_err(),
                "must reject {bad}"
            );
        }

        // Home directory exact match denied; normal subdir allowed.
        for home in home_dir_candidates() {
            if home.is_absolute() {
                assert!(
                    validate_project_root_with_app_dirs(&home, None).is_err(),
                    "must reject home dir itself: {}",
                    home.display()
                );
                let docs = home.join("Documents");
                if !crate::agent_gate_policy::is_symlink_or_reparse_point(&docs) {
                    assert!(
                        validate_project_root_with_app_dirs(
                            &docs.join("NikoBuddySyntheticBook"),
                            None
                        )
                        .is_ok(),
                        "subdir under home should be allowed"
                    );
                }
            }
        }

        // Regular file rejected.
        let file_path = tmp.path().join("not_a_dir.txt");
        fs::write(&file_path, "hello").unwrap();
        assert!(validate_project_root_with_app_dirs(&file_path, None).is_err());

        // Symlink / junction root (including trailing slash/dot and uncreated child) rejected.
        let link_root = tmp.path().join("linked_root");
        assert!(create_dir_link(&link_root, &valid_existing));
        // Unix 上反斜杠是合法文件名字符，不构成路径末尾分隔符。
        #[cfg(windows)]
        let suffixes: &[&str] = &["", "/", "\\", "/.", "\\."];
        #[cfg(not(windows))]
        let suffixes: &[&str] = &["", "/", "/."];
        for suffix in suffixes {
            let candidate = PathBuf::from(format!("{}{suffix}", link_root.display()));
            assert!(validate_project_root_with_app_dirs(&candidate, None).is_err());
        }
        assert!(validate_project_root_with_app_dirs(&link_root.join("child"), None).is_err());

        // AppDirs conflict (exact, child, and encompassing ancestor) rejected; sibling allowed.
        let app_root = tmp.path().join("AppRoot");
        let app_data = app_root.join("Data");
        let app_cfg = app_root.join("Config");
        let app_local = app_root.join("Local");
        let res_dir = app_root.join("Resources");
        let exe_dir = app_root.join("Bin");
        let dirs = AppDirs {
            app_data_dir: Some(app_data.clone()),
            app_config_dir: Some(app_cfg.clone()),
            app_local_data_dir: Some(app_local.clone()),
            resource_dir: Some(res_dir.clone()),
            executable_dir: Some(exe_dir.clone()),
            user_assets_root: Some(app_data.join(".niko-buddy").join("user-assets")),
        };
        for conflict in [
            app_root.clone(),
            app_data.clone(),
            app_data.join("MyBook"),
            app_cfg,
            app_local,
            res_dir,
            exe_dir,
        ] {
            assert!(
                validate_project_root_with_app_dirs(&conflict, Some(&dirs)).is_err(),
                "must reject AppDirs conflict {}",
                conflict.display()
            );
        }
        assert!(validate_project_root_with_app_dirs(
            &tmp.path().join("UserSiblingBook"),
            Some(&dirs)
        )
        .is_ok());
    }

    #[test]
    fn runtime_helpers_enforce_validation_and_deduplication() {
        let tmp = TempDir::new("runtime");
        let proj = tmp.path().join("RuntimeProj");
        let file = tmp.path().join("sample.md");
        fs::create_dir_all(&proj).unwrap();
        fs::write(&file, "content").unwrap();

        // Non-temp unlisted path must fail assert_path even under #[cfg(test)].
        let outside = if cfg!(windows) {
            PathBuf::from(r"C:\niko_buddy_nonexistent_outside_scope\secret.md")
        } else {
            PathBuf::from("/niko_buddy_nonexistent_outside_scope/secret.md")
        };
        assert_denied(assert_path(&outside, Access::Read));

        // #[cfg(test)] temp_dir is authorized in assert_path for existing test suites.
        assert!(assert_path(&file, Access::Read).is_ok());

        // register_project_root validates and deduplicates.
        assert!(
            register_project_root(Path::new(if cfg!(windows) { r"C:\" } else { "/" })).is_err()
        );
        assert!(register_project_root(&proj).is_ok());
        assert!(register_project_root(&proj).is_ok());

        // Grant target kind enforcement.
        assert!(grant_open_file(&proj).is_err());
        assert!(grant_save_file(&proj).is_err());
        assert!(grant_dir_subtree(&file).is_err());
        assert!(grant_open_file(&file).is_ok());
        assert!(grant_save_file(&tmp.path().join("new_export.md")).is_ok());
        assert!(grant_dir_subtree(&proj).is_ok());
    }

    #[test]
    fn resolve_path_fails_closed_on_dangling_link_and_non_not_found_errors() {
        let tmp = TempDir::new("fail-closed");
        let proj = tmp.path().join("proj");
        fs::create_dir_all(&proj).unwrap();
        let cfg = ScopeConfig {
            project_roots: vec![proj.clone()],
            ..Default::default()
        };

        // 1) 已存在节点为悬空符号链接/Junction，canonicalize 失败必须 fail-closed 拒绝。
        let dangling = proj.join("dangling_link");
        let missing_target = tmp.path().join("never_existed");
        assert!(create_dir_link(&dangling, &missing_target));
        assert!(resolve_path_and_components(&dangling).is_err());
        assert!(resolve_path_and_components(&dangling.join("sub").join("note.md")).is_err());
        assert_denied(check(&dangling.join("note.md"), Access::Read, &cfg));

        // 2) symlink_metadata 返回 NotFound 之外错误（Windows 非法文件名字符 / POSIX ENOTDIR）必须 fail-closed。
        #[cfg(windows)]
        {
            let invalid_name_path = proj.join("bad<seg>").join("child.md");
            assert!(resolve_path_and_components(&invalid_name_path).is_err());
            assert_denied(check(&invalid_name_path, Access::Read, &cfg));
        }
        #[cfg(not(windows))]
        {
            let regular_file = proj.join("regular.txt");
            fs::write(&regular_file, "data").unwrap();
            let under_file = regular_file.join("child.md");
            assert!(resolve_path_and_components(&under_file).is_err());
            assert_denied(check(&under_file, Access::Read, &cfg));
        }
    }

    #[test]
    fn blocks_git_directory_writes_and_unsafe_workspace_candidates() {
        let tmp = TempDir::new("git-defense");
        let proj = tmp.path().join("NovelProj");
        let assets = tmp.path().join("UserAssets");
        let protected_data = tmp.path().join("AppDataProtected");
        fs::create_dir_all(proj.join(".git").join("hooks")).unwrap();
        fs::create_dir_all(assets.join(".git")).unwrap();
        fs::create_dir_all(&protected_data).unwrap();

        let cfg = ScopeConfig {
            project_roots: vec![proj.clone()],
            user_assets_root: Some(assets.clone()),
            deny_roots: vec![protected_data.clone()],
            ..Default::default()
        };

        assert_denied(check(
            &proj.join(".git").join("config"),
            Access::Write,
            &cfg,
        ));
        assert_denied(check(
            &proj.join(".git").join("hooks").join("pre-commit"),
            Access::Write,
            &cfg,
        ));
        if cfg!(windows) {
            assert_denied(check(
                &proj.join(".git.").join("config"),
                Access::Write,
                &cfg,
            ));
        }
        assert_denied(check(&assets.join(".git").join("HEAD"), Access::Read, &cfg));
        assert!(check(&proj.join("chapters").join("ch1.md"), Access::Write, &cfg).is_ok());

        let override_dirs = AppDirs {
            app_data_dir: Some(protected_data.clone()),
            ..Default::default()
        };
        with_test_scope_override(true, Some(override_dirs), || {
            assert_denied(assert_safe_workspace_root_candidate(&proj.join(".git")));
            assert_denied(assert_safe_workspace_root_candidate(
                &tmp.path().join(".ssh"),
            ));
            assert_denied(assert_safe_workspace_root_candidate(&protected_data));
            let sys_root = if cfg!(windows) {
                PathBuf::from(r"C:\Windows")
            } else {
                PathBuf::from("/etc")
            };
            assert_denied(assert_safe_workspace_root_candidate(&sys_root));
            assert!(assert_safe_workspace_root_candidate(&proj).is_ok());
        });
    }

    #[derive(Default)]
    struct ScopeVaultBackend {
        entries: std::sync::Mutex<Vec<(String, String)>>,
    }

    impl crate::credential_vault::VaultBackend for ScopeVaultBackend {
        fn set(&self, _service: &str, account: &str, secret: &str) -> Result<(), String> {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|(a, _)| a != account);
            guard.push((account.to_string(), secret.to_string()));
            Ok(())
        }

        fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
            let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Ok(guard
                .iter()
                .find(|(a, _)| a == account)
                .map(|(_, s)| s.clone()))
        }

        fn delete(&self, _service: &str, account: &str) -> Result<bool, String> {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let before = guard.len();
            guard.retain(|(a, _)| a != account);
            Ok(before != guard.len())
        }
    }

    struct LockTestCleanup<'a> {
        _lock_gate: crate::app_lock::TestLockGateGuard,
        _lock: tokio::sync::MutexGuard<'a, ()>,
    }

    impl Drop for LockTestCleanup<'_> {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(false);
            crate::credential_vault::__set_test_backend(None);
        }
    }

    #[test]
    fn assert_path_blocks_when_app_locked_and_allows_after_unlock() {
        let tmp = TempDir::new("app-lock-scope");
        let proj = tmp.path().join("NovelProj");
        fs::create_dir_all(proj.join("chapters")).unwrap();
        let chapter = proj.join("chapters").join("ch1.md");
        fs::write(&chapter, "content").unwrap();

        let _lock_guard = LockTestCleanup {
            _lock_gate: crate::app_lock::TestLockGateGuard::enable(),
            _lock: crate::credential_vault::vault_test_serial(),
        };
        crate::app_lock::__set_unlocked_for_test(false);
        crate::credential_vault::__set_test_backend(Some(std::sync::Arc::new(
            ScopeVaultBackend::default(),
        )));

        let override_dirs = AppDirs {
            ..Default::default()
        };
        with_test_scope_override(false, Some(override_dirs), || {
            let _proj_guard = register_project_root(&proj);

            // NotConfigured state allows project file access.
            assert!(assert_path(&chapter, Access::Read).is_ok());

            // Configure passphrase in MemoryVault while UNLOCKED=false -> fail closed.
            crate::credential_vault::vault_put_secret(
                crate::app_lock::APP_LOCK_KEY.to_string(),
                "stub-verifier".to_string(),
            )
            .unwrap();
            let err = assert_path(&chapter, Access::Read).unwrap_err();
            assert!(err.contains("[app_lock]"), "{err}");

            // Once unlocked, valid project reads pass.
            crate::app_lock::__set_unlocked_for_test(true);
            assert!(assert_path(&chapter, Access::Read).is_ok());
        });
    }

    #[test]
    fn snapshot_handles_lazy_user_assets_and_unresolvable_deny_root_fail_closed() {
        let tmp = TempDir::new("snap-cache");
        let proj = tmp.path().join("NovelProj");
        fs::create_dir_all(&proj).unwrap();
        let proj_file = proj.join("chapter.md");
        fs::write(&proj_file, "hello").unwrap();

        let late_assets = tmp.path().join("late-user-assets");
        let app_dirs = AppDirs {
            user_assets_root: Some(late_assets.clone()),
            ..Default::default()
        };
        let mut state = ScopeState::default();
        state
            .project_roots
            .push(normalize_scope_entry(&proj).expect("project root"));

        // user_assets_root 尚未创建时，快照记录 resolved_existing = false，但后续创建后仍可正确放行
        let snap_before = build_scope_snapshot(&app_dirs, &state, false);
        assert!(snap_before
            .user_assets
            .as_ref()
            .is_some_and(|ua| !ua.resolved_existing));

        fs::create_dir_all(&late_assets).unwrap();
        let asset_file = late_assets.join("avatar.png");
        fs::write(&asset_file, b"png").unwrap();
        let blocked_truth = late_assets.join("trusted-workspaces.json");
        let blocked_publishers = late_assets.join("trusted-publishers.json");
        let proj_publishers = proj.join("trusted-publishers.json");
        assert!(check_with_snapshot(&asset_file, Access::Write, &snap_before).is_ok());
        assert!(check_with_snapshot(&blocked_truth, Access::Read, &snap_before).is_err());
        assert!(check_with_snapshot(&blocked_publishers, Access::Read, &snap_before).is_err());
        assert!(check_with_snapshot(&blocked_publishers, Access::Write, &snap_before).is_err());
        assert!(check_with_snapshot(&proj_publishers, Access::Write, &snap_before).is_err());

        let snap_after = build_scope_snapshot(&app_dirs, &state, false);
        assert!(snap_after
            .user_assets
            .as_ref()
            .is_some_and(|ua| ua.resolved_existing));
        assert!(check_with_snapshot(&asset_file, Access::Read, &snap_after).is_ok());

        // deny_root 含无法规范化的相对路径时必须 fail-closed 拒绝所有访问
        let bad_dirs = AppDirs {
            app_data_dir: Some(PathBuf::from("relative/unresolvable/deny")),
            ..Default::default()
        };
        let bad_snap = build_scope_snapshot(&bad_dirs, &state, false);
        assert!(bad_snap
            .deny_roots
            .iter()
            .any(|d| matches!(d, ResolvedDenyRoot::Unresolvable(_))));
        assert!(check_with_snapshot(&proj_file, Access::Read, &bad_snap).is_err());
    }
}
