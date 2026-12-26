// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 受信任工作区根目录白名单管理（Stage 1 Lifecycle）。
//!
//! 职责：
//! - 将受信任的工作区根目录列表持久化至应用数据目录 JSON 文件（原子写入）；
//! - 提供 `get_roots`、`add_root`、`remove_root` 与 `is_path_trusted_or_child`；
//! - 强制执行 `canonicalize`、符号链接/Windows Junction/重解析点拦截、驱动器根目录拒绝与组件边界前缀比对。

use std::fs;
use std::io::ErrorKind;
#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
    strip_trailing_entry_traversal,
};
use crate::commands::fs::write_atomic_physical_bytes;
use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};

const TRUSTED_WORKSPACES_SCHEMA_VERSION: u32 = 1;

fn default_version() -> u32 {
    TRUSTED_WORKSPACES_SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustedWorkspacesFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    roots: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum PersistedTrustedWorkspaces {
    Versioned(TrustedWorkspacesFile),
    LegacyList(Vec<String>),
}

/// 归一化后的路径组件，用于跨斜杠/大小写（Windows）/长路径前缀的精确组件边界比对。
#[derive(Debug, Clone, PartialEq, Eq)]
enum NormComponent {
    #[cfg(any(windows, test))]
    Prefix(String),
    Root,
    Normal(String),
}

/// 剥离 Windows 逐字长路径前缀（`\\?\` 与 `\\?\UNC\`）以便展示与统一比对。
pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
        {
            return PathBuf::from(format!(r"\\{}", &raw[8..]));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        if raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
        {
            return PathBuf::from(format!("//{}", &raw[8..]));
        }
        if let Some(rest) = raw.strip_prefix("//?/") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

pub(crate) fn clean_display_path(path: &Path) -> String {
    let stripped = strip_verbatim_prefix(path);
    let normalized = strip_trailing_entry_traversal(&stripped);
    normalized.to_string_lossy().into_owned()
}

fn normalize_components(path: &Path) -> Result<Vec<NormComponent>, String> {
    let clean = strip_verbatim_prefix(path);
    let mut out = Vec::new();
    for comp in clean.components() {
        match comp {
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                match prefix.kind() {
                    Prefix::DeviceNS(_) | Prefix::Verbatim(_) => {
                        return Err(format!(
                            "Unsupported Windows device or verbatim path prefix: '{}'",
                            path.display()
                        ));
                    }
                    _ => {}
                }
                let raw_prefix = prefix.as_os_str().to_string_lossy().replace('\\', "/");
                out.push(NormComponent::Prefix(raw_prefix.to_lowercase()));
            }
            #[cfg(not(windows))]
            Component::Prefix(_) => {}
            Component::RootDir => out.push(NormComponent::Root),
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err(format!(
                    "Path traversal ('..') is forbidden in trusted workspace path: '{}'",
                    path.display()
                ));
            }
            Component::Normal(seg) => {
                let text = seg.to_string_lossy();
                #[cfg(windows)]
                let normalized = text.to_lowercase();
                #[cfg(not(windows))]
                let normalized = text.into_owned();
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

/// 纯路径组件边界前缀判定（供单元测试与跨平台路径比对复用）：
/// 确保 `/work` 绝不匹配 `/work2`，且 `C:\proj` 绝不匹配 `C:\proj2`。
#[cfg(test)]
fn is_component_prefix_path(root: &Path, candidate: &Path) -> Result<bool, String> {
    let root_comps = normalize_components(root)?;
    let cand_comps = normalize_components(candidate)?;
    if !has_normal_component(&root_comps) || !has_normal_component(&cand_comps) {
        return Err("Refusing filesystem root path".to_string());
    }
    Ok(is_components_prefix(&root_comps, &cand_comps))
}

fn is_sensitive_credential_segment(seg: &str) -> bool {
    matches!(
        seg.to_ascii_lowercase().as_str(),
        ".ssh" | ".gnupg" | ".aws" | ".kube" | ".gemini"
    )
}

fn assert_not_sensitive_system_or_credential_dir(
    comps: &[NormComponent],
    raw_display: &str,
) -> Result<(), String> {
    for (idx, comp) in comps.iter().enumerate() {
        if let NormComponent::Normal(seg) = comp {
            if is_sensitive_credential_segment(seg) {
                return Err(format!(
                    "Refusing credential directory '{seg}' as trusted workspace: '{raw_display}'"
                ));
            }
            if seg.eq_ignore_ascii_case(".config") {
                if let Some(NormComponent::Normal(next)) = comps.get(idx + 1) {
                    if next.eq_ignore_ascii_case("gh") {
                        return Err(format!(
                            "Refusing credential directory '.config/gh' as trusted workspace: '{raw_display}'"
                        ));
                    }
                }
            }
        }
    }

    // Windows 操作系统关键目录（保留 C:\Users 与 %TEMP% 以便用户项目与烟测正常运行）
    #[cfg(any(windows, test))]
    if matches!(comps.first(), Some(NormComponent::Prefix(_)))
        && matches!(comps.get(1), Some(NormComponent::Root))
    {
        if let Some(NormComponent::Normal(first)) = comps.get(2) {
            if matches!(
                first.to_ascii_lowercase().as_str(),
                "windows"
                    | "program files"
                    | "program files (x86)"
                    | "programdata"
                    | "system volume information"
                    | "$recycle.bin"
                    | "recovery"
            ) {
                return Err(format!(
                    "Refusing Windows OS directory '{first}' as trusted workspace: '{raw_display}'"
                ));
            }
        }
    }

    // POSIX 操作系统关键目录（保留 /tmp、/var/tmp、/var/folders 与 /private/var/folders）
    if matches!(comps.first(), Some(NormComponent::Root)) {
        if let Some(NormComponent::Normal(first)) = comps.get(1) {
            let first_lower = first.to_ascii_lowercase();
            if matches!(
                first_lower.as_str(),
                "etc"
                    | "usr"
                    | "bin"
                    | "sbin"
                    | "lib"
                    | "lib64"
                    | "proc"
                    | "sys"
                    | "dev"
                    | "boot"
                    | "root"
                    | "system"
                    | "library"
                    | "applications"
            ) {
                return Err(format!(
                    "Refusing OS directory '/{first}' as trusted workspace: '{raw_display}'"
                ));
            }
            if first_lower == "var" {
                match comps.get(2) {
                    None => {
                        return Err(format!(
                            "Refusing OS directory '/var' as trusted workspace: '{raw_display}'"
                        ));
                    }
                    Some(NormComponent::Normal(second))
                        if matches!(
                            second.to_ascii_lowercase().as_str(),
                            "log" | "lib" | "run" | "db"
                        ) =>
                    {
                        return Err(format!(
                            "Refusing OS directory '/var/{second}' as trusted workspace: '{raw_display}'"
                        ));
                    }
                    _ => {}
                }
            }
            if first_lower == "private" {
                match comps.get(2) {
                    None => {
                        return Err(format!(
                            "Refusing OS directory '/private' as trusted workspace: '{raw_display}'"
                        ));
                    }
                    Some(NormComponent::Normal(second)) => {
                        let second_lower = second.to_ascii_lowercase();
                        if second_lower == "etc" {
                            return Err(format!(
                                "Refusing OS directory '/private/etc' as trusted workspace: '{raw_display}'"
                            ));
                        }
                        if second_lower == "var" {
                            match comps.get(3) {
                                None => {
                                    return Err(format!(
                                        "Refusing OS directory '/private/var' as trusted workspace: '{raw_display}'"
                                    ));
                                }
                                Some(NormComponent::Normal(third))
                                    if matches!(
                                        third.to_ascii_lowercase().as_str(),
                                        "log" | "lib" | "run" | "db"
                                    ) =>
                                {
                                    return Err(format!(
                                        "Refusing OS directory '/private/var/{third}' as trusted workspace: '{raw_display}'"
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

pub(crate) fn validate_basic_absolute_dir_syntax(raw: &str) -> Result<PathBuf, String> {
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(
            "Trusted workspace path must not contain control or NUL characters".to_string(),
        );
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Trusted workspace path must not be empty".to_string());
    }
    if trimmed.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return Err(format!(
            "Path traversal ('..') is forbidden in trusted workspace path: '{trimmed}'"
        ));
    }
    let raw_path = Path::new(trimmed);
    if raw_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "Path traversal ('..') is forbidden in trusted workspace path: '{trimmed}'"
        ));
    }
    if !raw_path.is_absolute() {
        return Err(format!(
            "Trusted workspace path must be an absolute path: '{trimmed}'"
        ));
    }

    let clean = strip_verbatim_prefix(raw_path);
    if !clean.is_absolute() {
        return Err(format!(
            "Trusted workspace path must be an absolute path: '{trimmed}'"
        ));
    }
    let comps = normalize_components(&clean)?;
    if !has_normal_component(&comps) {
        return Err(format!(
            "Refusing filesystem or drive root as trusted workspace: '{trimmed}'"
        ));
    }
    assert_not_sensitive_system_or_credential_dir(&comps, trimmed)?;

    Ok(strip_trailing_entry_traversal(raw_path))
}

fn canonicalize_existing_safe_dir_with(
    raw: &str,
    symlink_meta_fn: &dyn Fn(&Path) -> std::io::Result<fs::Metadata>,
    canon_fn: &dyn Fn(&Path) -> std::io::Result<PathBuf>,
    meta_fn: &dyn Fn(&Path) -> std::io::Result<fs::Metadata>,
) -> Result<(PathBuf, Vec<NormComponent>), String> {
    let stripped = validate_basic_absolute_dir_syntax(raw)?;
    assert_no_symlink_or_reparse_in_scope(&stripped, None)?;

    let meta = match symlink_meta_fn(&stripped) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Err(format!(
                "Trusted workspace directory does not exist: '{}'",
                stripped.display()
            ));
        }
        Err(e) => {
            return Err(format!(
                "Failed to inspect trusted workspace directory '{}': {e}",
                stripped.display()
            ));
        }
    };
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "Symlink or reparse point rejected as trusted workspace: '{}'",
            stripped.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "Trusted workspace path must be a directory: '{}'",
            stripped.display()
        ));
    }

    let canon = canon_fn(&stripped)
        .ctx_quoted_path("Failed to canonicalize trusted workspace", &stripped)?;
    let canon_meta = meta_fn(&canon)
        .ctx_quoted_path("Failed to verify canonicalized trusted workspace", &canon)?;
    if !canon_meta.is_dir() {
        return Err(format!(
            "Canonicalized trusted workspace path is not a directory: '{}'",
            canon.display()
        ));
    }

    let display_path = strip_verbatim_prefix(&canon);
    let comps = normalize_components(&display_path)?;
    if !has_normal_component(&comps) {
        return Err(format!(
            "Refusing filesystem or drive root as trusted workspace: '{}'",
            display_path.display()
        ));
    }
    assert_not_sensitive_system_or_credential_dir(&comps, &display_path.to_string_lossy())?;
    Ok((display_path, comps))
}

fn canonicalize_existing_safe_dir(raw: &str) -> Result<(PathBuf, Vec<NormComponent>), String> {
    canonicalize_existing_safe_dir_with(
        raw,
        &|p| fs::symlink_metadata(p),
        &|p| fs::canonicalize(p),
        &|p| fs::metadata(p),
    )
}

fn resolve_protected_dir_components_with(
    dir: &Path,
    symlink_meta_fn: &dyn Fn(&Path) -> std::io::Result<fs::Metadata>,
    canon_fn: &dyn Fn(&Path) -> std::io::Result<PathBuf>,
) -> Result<Vec<NormComponent>, String> {
    if dir.as_os_str().is_empty() {
        return Err("Protected directory path must not be empty".to_string());
    }
    let stripped = strip_verbatim_prefix(dir);
    if !stripped.is_absolute() {
        return Err(format!(
            "Protected directory path must be absolute: '{}'",
            dir.display()
        ));
    }
    match canon_fn(&stripped) {
        Ok(canon) => {
            let comps = normalize_components(&strip_verbatim_prefix(&canon))?;
            if !has_normal_component(&comps) {
                return Err(format!(
                    "Protected directory resolved to filesystem or drive root: '{}'",
                    canon.display()
                ));
            }
            return Ok(comps);
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "Failed to canonicalize protected directory '{}': {e}",
                stripped.display()
            ));
        }
    }

    let mut cursor = stripped.as_path();
    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match symlink_meta_fn(cursor) {
            Ok(_) => break,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let Some(name) = cursor.file_name() else {
                    break;
                };
                let Some(parent) = cursor.parent() else {
                    break;
                };
                missing_tail.push(name.to_os_string());
                cursor = parent;
            }
            Err(e) => {
                return Err(format!(
                    "Failed to inspect protected directory ancestor '{}': {e}",
                    cursor.display()
                ));
            }
        }
    }

    let comps = if !missing_tail.is_empty() {
        let canon_ancestor = canon_fn(cursor).ctx_quoted_path(
            "Failed to canonicalize protected directory ancestor",
            cursor,
        )?;
        let mut resolved = strip_verbatim_prefix(&canon_ancestor);
        for seg in missing_tail.iter().rev() {
            resolved.push(seg);
        }
        normalize_components(&resolved)?
    } else {
        normalize_components(&stripped)?
    };
    if !has_normal_component(&comps) {
        return Err(format!(
            "Protected directory has no normal path component: '{}'",
            stripped.display()
        ));
    }
    Ok(comps)
}

fn resolve_protected_dir_components(dir: &Path) -> Result<Vec<NormComponent>, String> {
    resolve_protected_dir_components_with(dir, &|p| fs::symlink_metadata(p), &|p| {
        fs::canonicalize(p)
    })
}

fn normalize_protected_dirs(protected_dirs: &[PathBuf]) -> Result<Vec<Vec<NormComponent>>, String> {
    let mut keys = Vec::new();
    for dir in protected_dirs {
        let k = resolve_protected_dir_components(dir)?;
        if !keys.iter().any(|existing| existing == &k) {
            keys.push(k);
        }
        // 同时登记原始去前缀的语法组件（如 macOS `/var/folders/...` 或 Windows 8.3 短名路径），
        // 使启动期零磁盘 canonicalize 的语法预检也能准确剥离与受保护目录别名重叠的条目。
        let stripped = strip_verbatim_prefix(dir);
        if stripped.is_absolute() {
            if let Ok(raw_k) = normalize_components(&stripped) {
                if has_normal_component(&raw_k) && !keys.iter().any(|existing| existing == &raw_k) {
                    keys.push(raw_k);
                }
            }
        }
    }
    Ok(keys)
}

fn has_protected_dir_conflict(
    protected_keys: &[Vec<NormComponent>],
    target_key: &[NormComponent],
) -> bool {
    protected_keys.iter().any(|protected| {
        is_components_prefix(protected, target_key) || is_components_prefix(target_key, protected)
    })
}

/// 内存中缓存的受信任根目录条目：缓存归一化组件键，避免 `add_root`/`remove_root` 在持锁期间重查未改动根，
/// 并将冷加载条目的磁盘 `canonicalize` 延迟至首次鉴权匹配（鉴权放行前始终实时做 symlink/reparse point fail-closed 校验）。
#[derive(Debug, Clone)]
struct CachedRootEntry {
    display: String,
    components: Vec<NormComponent>,
    canonicalized: bool,
}

fn deduplicate_loaded_roots(
    raw_roots: Vec<String>,
    protected_dirs: &[Vec<NormComponent>],
) -> Vec<CachedRootEntry> {
    let mut out: Vec<CachedRootEntry> = Vec::new();

    for entry in raw_roots {
        let Ok(stripped) = validate_basic_absolute_dir_syntax(&entry) else {
            continue;
        };
        let Ok(key) = normalize_components(&stripped) else {
            continue;
        };
        if !has_normal_component(&key)
            || has_protected_dir_conflict(protected_dirs, &key)
            || out.iter().any(|existing| existing.components == key)
        {
            continue;
        }
        out.push(CachedRootEntry {
            display: clean_display_path(&stripped),
            components: key,
            canonicalized: false,
        });
    }

    out
}

/// 受信任工作区白名单存储。
#[derive(Debug, Default)]
pub struct TrustedWorkspacesStore {
    config_path: Option<PathBuf>,
    roots: Mutex<Vec<CachedRootEntry>>,
    protected_dirs: Vec<Vec<NormComponent>>,
    /// DEF-W2-056：当 `app_data_dir` 或受保护应用目录无法解析/规范化时按 fail-closed 禁用全部写与授权路径变更。
    write_disabled_reason: Option<String>,
}

impl TrustedWorkspacesStore {
    /// 创建纯内存存储（供无盘测试使用）。
    pub fn in_memory() -> Self {
        Self::in_memory_with_protected_dirs(Vec::new())
    }

    /// 创建 fail-closed 写禁用纯内存存储（当 `app_data_dir` 无法解析或受保护目录规范化失败时使用）。
    pub fn in_memory_fail_closed(reason: impl Into<String>) -> Self {
        Self {
            config_path: None,
            roots: Mutex::new(Vec::new()),
            protected_dirs: Vec::new(),
            write_disabled_reason: Some(reason.into()),
        }
    }

    /// 创建附带受保护应用内部目录列表的纯内存降级存储；若受保护目录规范化失败则自动锁定 fail-closed。
    pub fn in_memory_with_protected_dirs(protected_dirs: Vec<PathBuf>) -> Self {
        match normalize_protected_dirs(&protected_dirs) {
            Ok(keys) => Self {
                config_path: None,
                roots: Mutex::new(Vec::new()),
                protected_dirs: keys,
                write_disabled_reason: None,
            },
            Err(err) => {
                log::error!(
                    "[trusted-workspaces] failed to normalize protected dirs (locking store fail-closed): {err}"
                );
                Self::in_memory_fail_closed(err)
            }
        }
    }

    /// 返回当前存储是否因受保护目录边界无法确认而处于 fail-closed 写禁用状态。
    pub fn is_write_disabled(&self) -> bool {
        self.write_disabled_reason.is_some()
    }

    /// 兼容别名：返回当前存储是否处于 fail-closed 锁闭态（供 `fs_scope` 协同守卫复用）。
    pub fn is_fail_closed(&self) -> bool {
        self.is_write_disabled()
    }

    /// 从指定 JSON 配置文件加载或初始化存储。
    pub fn load_or_new(config_path: PathBuf) -> Result<Self, String> {
        Self::load_or_new_with_protected_dirs(config_path, Vec::new())
    }

    /// 从指定 JSON 配置文件加载或初始化存储，并屏蔽受保护的应用内部目录及其子/祖先范围。
    pub fn load_or_new_with_protected_dirs(
        config_path: PathBuf,
        protected_dirs: Vec<PathBuf>,
    ) -> Result<Self, String> {
        if config_path.as_os_str().is_empty() {
            return Err("Trusted workspaces config path must not be empty".to_string());
        }
        assert_no_symlink_or_reparse_in_scope(&config_path, None)?;
        let protected_keys = normalize_protected_dirs(&protected_dirs)?;

        let roots = match fs::symlink_metadata(&config_path) {
            Ok(meta) => {
                if metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "Refusing symlink or reparse point for trusted workspaces config: '{}'",
                        config_path.display()
                    ));
                }
                if !meta.is_file() {
                    return Err(format!(
                        "Trusted workspaces config path is not a regular file: '{}'",
                        config_path.display()
                    ));
                }
                let raw = fs::read_to_string(&config_path)
                    .ctx_quoted_path("Failed to read trusted workspaces config", &config_path)?;
                if raw.trim().is_empty() {
                    Vec::new()
                } else {
                    let parsed: PersistedTrustedWorkspaces = serde_json::from_str(&raw)
                        .ctx_quoted_path(
                            "Malformed JSON in trusted workspaces config",
                            &config_path,
                        )?;
                    let loaded = match parsed {
                        PersistedTrustedWorkspaces::Versioned(file) => file.roots,
                        PersistedTrustedWorkspaces::LegacyList(list) => list,
                    };
                    deduplicate_loaded_roots(loaded, &protected_keys)
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Vec::new(),
            Err(e) => {
                return Err(format!(
                    "Failed to inspect trusted workspaces config '{}': {e}",
                    config_path.display()
                ));
            }
        };

        Ok(Self {
            config_path: Some(config_path),
            roots: Mutex::new(roots),
            protected_dirs: protected_keys,
            write_disabled_reason: None,
        })
    }

    fn assert_writable(&self) -> Result<(), String> {
        if let Some(reason) = &self.write_disabled_reason {
            return Err(format!(
                "Trusted workspaces store is locked fail-closed because protected application directories could not be resolved: {reason}"
            ));
        }
        Ok(())
    }

    fn assert_not_protected_dir(
        &self,
        target_key: &[NormComponent],
        display: &str,
    ) -> Result<(), String> {
        if has_protected_dir_conflict(&self.protected_dirs, target_key) {
            return Err(format!(
                "Refusing protected application directory or encompassing ancestor as trusted workspace: '{display}'"
            ));
        }
        Ok(())
    }

    /// 返回当前受信任根目录列表快照。
    pub fn get_roots(&self) -> Vec<String> {
        self.lock_roots()
            .iter()
            .map(|entry| entry.display.clone())
            .collect()
    }

    /// 校验、规范化并新增一个受信任工作区根目录（原位去重并落盘）。
    pub fn add_root(&self, raw_path: &str) -> Result<Vec<String>, String> {
        self.assert_writable()?;
        let (canon_display, target_key) = canonicalize_existing_safe_dir(raw_path)?;
        let display_str = clean_display_path(&canon_display);
        self.assert_not_protected_dir(&target_key, &display_str)?;
        let raw_stripped_key = validate_basic_absolute_dir_syntax(raw_path)
            .ok()
            .and_then(|s| normalize_components(&s).ok());

        let mut guard = self.lock_roots();
        let mut next: Vec<CachedRootEntry> = Vec::with_capacity(guard.len() + 1);
        let mut inserted = false;

        for existing in guard.iter() {
            let matches_target = existing.components == target_key
                || raw_stripped_key
                    .as_ref()
                    .is_some_and(|rk| !existing.canonicalized && existing.components == *rk);
            if matches_target {
                if !inserted {
                    next.push(CachedRootEntry {
                        display: display_str.clone(),
                        components: target_key.clone(),
                        canonicalized: true,
                    });
                    inserted = true;
                }
                continue;
            }
            if !next.iter().any(|k| k.components == existing.components) {
                next.push(existing.clone());
            }
        }

        if !inserted {
            next.push(CachedRootEntry {
                display: display_str,
                components: target_key,
                canonicalized: true,
            });
        }

        let current_displays: Vec<String> = guard.iter().map(|e| e.display.clone()).collect();
        let next_displays: Vec<String> = next.iter().map(|e| e.display.clone()).collect();
        if current_displays != next_displays {
            self.persist_roots(&next_displays)?;
        }
        *guard = next;
        Ok(next_displays)
    }

    /// 移除指定工作区根目录（按规范化路径匹配）并落盘。
    pub fn remove_root(&self, raw_path: &str) -> Result<Vec<String>, String> {
        self.assert_writable()?;
        let stripped = validate_basic_absolute_dir_syntax(raw_path)?;
        let raw_key = normalize_components(&stripped)?;
        let canon_key = canonicalize_existing_safe_dir(raw_path)
            .ok()
            .map(|(_, key)| key);

        let mut guard = self.lock_roots();
        let next: Vec<CachedRootEntry> = guard
            .iter()
            .filter(|existing| {
                if existing.components == raw_key {
                    return false;
                }
                if let Some(ref ck) = canon_key {
                    if existing.components == *ck {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect();

        let current_displays: Vec<String> = guard.iter().map(|e| e.display.clone()).collect();
        let next_displays: Vec<String> = next.iter().map(|e| e.display.clone()).collect();
        if current_displays != next_displays {
            self.persist_roots(&next_displays)?;
            *guard = next;
        }
        Ok(next_displays)
    }

    /// 校验目标路径本身及其祖先无越权符号链接/重解析点，且为受信任根目录自身或其安全子目录。
    pub fn is_path_trusted_or_child(&self, candidate: impl AsRef<Path>) -> Result<bool, String> {
        self.assert_writable()?;
        let raw = candidate
            .as_ref()
            .to_str()
            .ok_or_msg("Trusted workspace candidate path must be valid UTF-8")?;
        let (_cand_display, cand_key) = canonicalize_existing_safe_dir(raw)?;
        let roots_snapshot = self.lock_roots().clone();
        Ok(self.matches_verified_roots(&roots_snapshot, &cand_key))
    }

    /// 供 `project.create` 等尚待创建子路径使用：沿祖先回溯至最深已存在目录并做 `canonicalize`
    /// 与符号链接/重解析点检查，再按组件前缀验证是否位于受信任根目录内。
    pub fn is_path_or_existing_ancestor_trusted(
        &self,
        candidate: impl AsRef<Path>,
    ) -> Result<bool, String> {
        self.assert_writable()?;
        let raw = candidate
            .as_ref()
            .to_str()
            .ok_or_msg("Trusted workspace candidate path must be valid UTF-8")?;
        let stripped = validate_basic_absolute_dir_syntax(raw)?;
        assert_no_symlink_or_reparse_in_scope(&stripped, None)?;

        let mut cursor = stripped.as_path();
        let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
        loop {
            match fs::symlink_metadata(cursor) {
                Ok(meta) => {
                    if metadata_is_symlink_or_reparse_point(&meta) {
                        return Err(format!(
                            "Symlink or reparse point rejected in path: '{}'",
                            cursor.display()
                        ));
                    }
                    if !meta.is_dir() {
                        return Err(format!(
                            "Existing ancestor is not a directory: '{}'",
                            cursor.display()
                        ));
                    }
                    break;
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    let Some(name) = cursor.file_name() else {
                        return Err(format!(
                            "No existing ancestor directory for '{}'",
                            stripped.display()
                        ));
                    };
                    missing_tail.push(name.to_os_string());
                    cursor = cursor.parent().ok_or_fmt(format_args!(
                        "No existing ancestor directory for '{}'",
                        stripped.display()
                    ))?;
                }
                Err(e) => {
                    return Err(format!(
                        "Failed to inspect ancestor path '{}': {e}",
                        cursor.display()
                    ));
                }
            }
        }

        let cursor_str = cursor
            .to_str()
            .ok_or_msg("Ancestor path must be valid UTF-8")?;
        let (mut resolved, _) = canonicalize_existing_safe_dir(cursor_str)?;
        for seg in missing_tail.iter().rev() {
            resolved.push(seg);
        }
        let cand_key = normalize_components(&resolved)?;
        if !has_normal_component(&cand_key) {
            return Err(format!(
                "Refusing filesystem or drive root as trusted workspace: '{}'",
                resolved.display()
            ));
        }
        assert_not_sensitive_system_or_credential_dir(&cand_key, &resolved.to_string_lossy())?;
        self.assert_not_protected_dir(&cand_key, &resolved.to_string_lossy())?;

        let roots_snapshot = self.lock_roots().clone();
        Ok(self.matches_verified_roots(&roots_snapshot, &cand_key))
    }

    fn matches_verified_roots(
        &self,
        roots_snapshot: &[CachedRootEntry],
        cand_key: &[NormComponent],
    ) -> bool {
        if has_protected_dir_conflict(&self.protected_dirs, cand_key) {
            return false;
        }
        let mut resolved_updates: Vec<(String, Vec<NormComponent>)> = Vec::new();
        let mut matched = false;
        for root_entry in roots_snapshot {
            // 已规范化的条目若缓存前缀与目标组件不重叠，跳过磁盘探针避免唤醒无关外部卷；
            // 任何放行前都必须对命中的根重新执行实时 canonicalize + symlink/reparse point fail-closed 校验。
            if root_entry.canonicalized && !is_components_prefix(&root_entry.components, cand_key) {
                continue;
            }
            let Ok((_, root_key)) = canonicalize_existing_safe_dir(&root_entry.display) else {
                continue;
            };
            if !root_entry.canonicalized {
                resolved_updates.push((root_entry.display.clone(), root_key.clone()));
            }
            if has_protected_dir_conflict(&self.protected_dirs, &root_key) {
                continue;
            }
            if is_components_prefix(&root_key, cand_key) {
                matched = true;
                break;
            }
        }
        if !resolved_updates.is_empty() {
            let mut guard = self.lock_roots();
            for (display, canon_key) in resolved_updates {
                if let Some(slot) = guard
                    .iter_mut()
                    .find(|item| !item.canonicalized && item.display == display)
                {
                    slot.components = canon_key;
                    slot.canonicalized = true;
                }
            }
        }
        matched
    }

    fn persist_roots(&self, roots: &[String]) -> Result<(), String> {
        let Some(config_path) = self.config_path.as_deref() else {
            return Ok(());
        };
        assert_no_symlink_or_reparse_in_scope(config_path, None)?;
        if let Some(parent) = config_path.parent() {
            assert_no_symlink_or_reparse_in_scope(parent, None)?;
            fs::create_dir_all(parent)
                .ctx_quoted_path("Failed to create trusted workspaces config dir", parent)?;
        }
        assert_no_symlink_or_reparse_in_scope(config_path, None)?;
        if let Ok(meta) = fs::symlink_metadata(config_path) {
            if metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected at trusted workspaces config: '{}'",
                    config_path.display()
                ));
            }
        }

        let payload = TrustedWorkspacesFile {
            version: TRUSTED_WORKSPACES_SCHEMA_VERSION,
            roots: roots.to_vec(),
        };
        let mut serialized = serde_json::to_string_pretty(&payload)
            .ctx("Failed to serialize trusted workspaces config")?;
        serialized.push('\n');
        write_atomic_physical_bytes(config_path, serialized.as_bytes())
    }

    fn lock_roots(&self) -> std::sync::MutexGuard<'_, Vec<CachedRootEntry>> {
        lock_recover(&self.roots)
    }
}

/// 校验并规范化已存在的安全目录为不带 `\\?\` 且统一正斜杠 `/` 的显示路径。
pub(crate) fn clean_existing_dir_forward(raw: &str) -> Result<String, String> {
    let (canon_path, _) = canonicalize_existing_safe_dir(raw)?;
    Ok(clean_display_path(&canon_path).replace('\\', "/"))
}

/// 归一化待比较的项目路径组件：优先解析已存在安全目录；若路径尚未/未曾落盘（如单测 mock），
/// 仅在确认为 `NotFound` 时回退至语法合法绝对路径的组件归一化；符号链接、Junction 与 `..` 严禁回退。
fn normalized_project_key_for_compare(raw: &str) -> Result<(bool, Vec<NormComponent>), String> {
    match canonicalize_existing_safe_dir(raw) {
        Ok((_, key)) => Ok((true, key)),
        Err(canon_err) => {
            let stripped = validate_basic_absolute_dir_syntax(raw)?;
            match fs::symlink_metadata(&stripped) {
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                _ => return Err(canon_err),
            }
            let key = normalize_components(&stripped)?;
            if !has_normal_component(&key) {
                return Err("Refusing filesystem or drive root path".to_string());
            }
            Ok((false, key))
        }
    }
}

/// 判断两个项目路径是否指向同一项目（兼容正反斜杠、末尾斜杠、`\\?\` 前缀及 Windows 大小写，
/// 并对存在性不一致、符号链接/Junction 或遍历语法按 fail-closed 返回 `false`）。
pub(crate) fn paths_refer_to_same_project(a: &str, b: &str) -> bool {
    let Ok((exists_a, key_a)) = normalized_project_key_for_compare(a) else {
        return false;
    };
    let Ok((exists_b, key_b)) = normalized_project_key_for_compare(b) else {
        return false;
    };
    exists_a == exists_b && key_a == key_b
}

#[cfg(test)]
#[path = "trusted_workspaces_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "trusted_workspaces_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "trusted_workspaces_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "trusted_workspaces_w3c5_tests.rs"]
mod w3c5_tests;
