// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 文件系统作用域（FsScope）核心策略、运行时白名单状态与项目根目录校验。
//!
//! 职责：
//! - 纯策略函数 [`check`] 按固定 7 步优先级裁决任意绝对路径的读写权限；
//! - 进程级 [`AppDirs`]（`OnceLock`）与项目根/文件对话框授权状态（`Mutex`）支撑 [`assert_path`]；
//! - [`validate_project_root`] 拦截盘符根、UNC 共享根、家目录本体、系统目录、凭据目录、应用内部目录与符号链接/Junction。

use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use crate::agent_gate_policy::{
    is_os_canonical_system_symlink, metadata_is_symlink_or_reparse_point,
    strip_trailing_entry_traversal,
};
use crate::err_ctx::{lock_recover, rwlock_read_recover, rwlock_write_recover};
use crate::fs_scope_path::{
    has_normal_component, is_components_prefix, normalize_components, resolve_path_and_components,
    validate_raw_path, NormComponent, ResolvePathError,
};

fn format_resolve_denied(path: &Path, err: ResolvePathError) -> String {
    match err {
        ResolvePathError::SymlinkOrReparse => {
            format!(
                "FS_SCOPE_DENIED: 安全拦截 symlink or reparse point '{}'",
                path.display()
            )
        }
        ResolvePathError::Invalid => format!("FS_SCOPE_DENIED: '{}'", path.display()),
    }
}
use crate::mcp_server::trusted_workspaces::{strip_verbatim_prefix, TrustedWorkspacesStore};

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
static GLOBAL_TRUSTED_STORE: RwLock<Option<Arc<TrustedWorkspacesStore>>> = RwLock::new(None);

/// 绑定全局 `TrustedWorkspacesStore`，用于在写路径上协同执行 fail-closed 锁闭校验。
pub(crate) fn set_global_trusted_store(store: Arc<TrustedWorkspacesStore>) {
    let mut slot = rwlock_write_recover(&GLOBAL_TRUSTED_STORE);
    *slot = Some(store);
}

#[cfg(test)]
pub(crate) fn swap_global_trusted_store_for_test(
    store: Option<Arc<TrustedWorkspacesStore>>,
) -> Option<Arc<TrustedWorkspacesStore>> {
    let mut slot = rwlock_write_recover(&GLOBAL_TRUSTED_STORE);
    std::mem::replace(&mut *slot, store)
}

fn is_global_trusted_store_fail_closed() -> bool {
    let slot = rwlock_read_recover(&GLOBAL_TRUSTED_STORE);
    slot.as_ref().is_some_and(|s| s.is_fail_closed())
}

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

fn lock_scope_state() -> std::sync::MutexGuard<'static, ScopeState> {
    lock_recover(&SCOPE_STATE)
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
    #[cfg(windows)]
    {
        seg.trim_end_matches(['.', ' '])
    }
    #[cfg(not(windows))]
    {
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
    let target_comps = match resolve_path_and_components(path) {
        Ok((_, comps)) => comps,
        Err(err) => return Err(format_resolve_denied(path, err)),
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

#[cfg(test)]
pub(crate) fn has_test_scope_override() -> bool {
    TEST_STRICT_NO_TEMP_DIR.with(|c| c.get())
        || TEST_APP_DIRS_OVERRIDE.with(|c| c.borrow().is_some())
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
    include_temp_dir: bool,
) -> ResolvedScopeSnapshot {
    #[cfg(not(test))]
    let _ = include_temp_dir;
    #[cfg(not(test))]
    let project_roots = state.project_roots.clone();
    #[cfg(test)]
    let project_roots = {
        let mut roots = state.project_roots.clone();
        if include_temp_dir {
            if let Some(temp_comps) = normalize_scope_entry(&std::env::temp_dir()) {
                roots.push(temp_comps);
            }
        }
        roots
    };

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
    let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
    *slot = Some(Arc::clone(&snap));
    snap
}

fn current_global_snapshot() -> Arc<ResolvedScopeSnapshot> {
    {
        let slot = rwlock_read_recover(&SCOPE_SNAPSHOT);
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
    let target_comps = match resolve_path_and_components(path) {
        Ok((_, comps)) => comps,
        Err(err) => return Err(format_resolve_denied(path, err)),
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
    #[cfg(test)]
    crate::tauri_test_harness::ensure_test_logger();
    if crate::app_lock::is_locked() {
        return crate::app_lock::require_unlocked();
    }
    if matches!(access, Access::Write) && is_global_trusted_store_fail_closed() {
        return Err(
            "TRUSTED_WORKSPACES_FAIL_CLOSED: write access denied because TrustedWorkspacesStore is in fail-closed mode"
                .to_string(),
        );
    }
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

type ResolvePathFn<'a> =
    &'a dyn Fn(&Path) -> Result<(PathBuf, Vec<NormComponent>), ResolvePathError>;

fn normalize_grant_target_with(
    path: &Path,
    kind: GrantTargetKind,
    resolve_fn: ResolvePathFn<'_>,
    symlink_meta_fn: &dyn Fn(&Path) -> std::io::Result<std::fs::Metadata>,
) -> Result<(PathBuf, Vec<NormComponent>), String> {
    let denied = || format!("FS_SCOPE_DENIED: '{}'", path.display());
    let (normalized, comps) = resolve_fn(path).map_err(|err| format_resolve_denied(path, err))?;
    if !has_normal_component(&comps) {
        return Err(denied());
    }
    match symlink_meta_fn(&normalized) {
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

fn normalize_grant_target(
    path: &Path,
    kind: GrantTargetKind,
) -> Result<(PathBuf, Vec<NormComponent>), String> {
    normalize_grant_target_with(path, kind, &resolve_path_and_components, &|p| {
        std::fs::symlink_metadata(p)
    })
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
    let Ok((_, comps)) = resolve_path_and_components(root) else {
        return Err(format!(
            "FS_SCOPE_DENIED: invalid project root '{}'",
            root.display()
        ));
    };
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

/// 校验目录是否已获显式授权（原生选择器 `DirSubtree`、已登记 `project_roots` 或受信任工作区），不回退测试 `temp_dir`。
pub(crate) fn is_directory_explicitly_authorized(dir: &Path) -> bool {
    let Some(comps) = normalize_scope_entry(dir) else {
        return false;
    };
    let trusted = rwlock_read_recover(&GLOBAL_TRUSTED_STORE)
        .as_ref()
        .is_some_and(|s| s.is_path_trusted_or_child(dir).unwrap_or(false));
    if trusted {
        return true;
    }
    let s = lock_scope_state();
    s.project_roots
        .iter()
        .any(|r| is_components_prefix(r, &comps))
        || s.grants
            .iter()
            .any(|g| matches!(g, ResolvedGrant::DirSubtree(r) if is_components_prefix(r, &comps)))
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
    let Ok(raw_comps) = normalize_components(&stripped) else {
        return Err(format!(
            "FS_SCOPE_DENIED: unsupported project root path '{}'",
            root.display()
        ));
    };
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

    let Ok((_, canon_comps)) = resolve_path_and_components(&stripped) else {
        return Err(format!(
            "FS_SCOPE_DENIED: failed to resolve project root '{}'",
            root.display()
        ));
    };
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

fn assert_safe_workspace_root_candidate_with_snapshot(
    path: &Path,
    snap: &ResolvedScopeSnapshot,
) -> Result<(), String> {
    validate_project_root(path)?;
    let Ok((_, comps)) = resolve_path_and_components(path) else {
        return Err(format!(
            "FS_SCOPE_DENIED: invalid workspace root '{}'",
            path.display()
        ));
    };
    if path_hits_git_dir(&comps) || rel_hits_blocked_security_truth(&comps) {
        return Err(format!(
            "FS_SCOPE_DENIED: refusing internal or .git directory as workspace root '{}'",
            path.display()
        ));
    }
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

/// 校验待登记为可信工作区的候选路径（独立于已授权项目根之外，屏蔽系统目录、凭据目录、受保护应用目录与 `.git`）。
pub(crate) fn assert_safe_workspace_root_candidate(path: &Path) -> Result<(), String> {
    let snap = current_effective_snapshot();
    assert_safe_workspace_root_candidate_with_snapshot(path, &snap)
}

#[cfg(test)]
#[path = "fs_scope_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "fs_scope_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "fs_scope_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "fs_scope_w3c5_tests.rs"]
mod w3c5_tests;
