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
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
    strip_trailing_entry_traversal,
};
use crate::commands::fs::write_atomic_physical_bytes;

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
    Prefix(String),
    Root,
    Normal(String),
}

/// 剥离 Windows 逐字长路径前缀（`\\?\` 与 `\\?\UNC\`）以便展示与统一比对。
pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        if let Some(unc) = raw.strip_prefix("//?/UNC/") {
            return PathBuf::from(format!("//{unc}"));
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
                let normalized = if cfg!(windows) {
                    raw_prefix.to_lowercase()
                } else {
                    raw_prefix
                };
                out.push(NormComponent::Prefix(normalized));
            }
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

pub(crate) fn validate_basic_absolute_dir_syntax(raw: &str) -> Result<PathBuf, String> {
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Trusted workspace path must not contain control or NUL characters".to_string());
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

    Ok(strip_trailing_entry_traversal(raw_path))
}

fn canonicalize_existing_safe_dir(raw: &str) -> Result<(PathBuf, Vec<NormComponent>), String> {
    let stripped = validate_basic_absolute_dir_syntax(raw)?;
    assert_no_symlink_or_reparse_in_scope(&stripped, None)?;

    let meta = fs::symlink_metadata(&stripped).map_err(|e| match e.kind() {
        ErrorKind::NotFound => format!(
            "Trusted workspace directory does not exist: '{}'",
            stripped.display()
        ),
        _ => format!(
            "Failed to inspect trusted workspace directory '{}': {e}",
            stripped.display()
        ),
    })?;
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

    let canon = fs::canonicalize(&stripped).map_err(|e| {
        format!(
            "Failed to canonicalize trusted workspace '{}': {e}",
            stripped.display()
        )
    })?;
    let canon_meta = fs::metadata(&canon).map_err(|e| {
        format!(
            "Failed to verify canonicalized trusted workspace '{}': {e}",
            canon.display()
        )
    })?;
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
    Ok((display_path, comps))
}

fn deduplicate_loaded_roots(raw_roots: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen_keys: Vec<Vec<NormComponent>> = Vec::new();

    for entry in raw_roots {
        let Ok(stripped) = validate_basic_absolute_dir_syntax(&entry) else {
            continue;
        };
        match canonicalize_existing_safe_dir(&entry) {
            Ok((canon_path, key)) => {
                if !seen_keys.iter().any(|existing| existing == &key) {
                    seen_keys.push(key);
                    out.push(clean_display_path(&canon_path));
                }
            }
            Err(_) => {
                // 若条目因目录暂未挂载或缺失而未能 canonicalize，仍需剔除符号链接/非目录等明确危险项，
                // 仅保留语法合法但暂未找到的离线路径并按归一化组件去重。
                match fs::symlink_metadata(&stripped) {
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        if let Ok(key) = normalize_components(&stripped) {
                            if has_normal_component(&key)
                                && !seen_keys.iter().any(|existing| existing == &key)
                            {
                                seen_keys.push(key);
                                out.push(clean_display_path(&stripped));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    out
}

/// 受信任工作区白名单存储。
#[derive(Debug, Default)]
pub struct TrustedWorkspacesStore {
    config_path: Option<PathBuf>,
    roots: Mutex<Vec<String>>,
}

impl TrustedWorkspacesStore {
    /// 创建纯内存存储（供无盘测试使用）。
    pub fn in_memory() -> Self {
        Self {
            config_path: None,
            roots: Mutex::new(Vec::new()),
        }
    }

    /// 从指定 JSON 配置文件加载或初始化存储。
    pub fn load_or_new(config_path: PathBuf) -> Result<Self, String> {
        if config_path.as_os_str().is_empty() {
            return Err("Trusted workspaces config path must not be empty".to_string());
        }
        assert_no_symlink_or_reparse_in_scope(&config_path, None)?;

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
                let raw = fs::read_to_string(&config_path).map_err(|e| {
                    format!(
                        "Failed to read trusted workspaces config '{}': {e}",
                        config_path.display()
                    )
                })?;
                if raw.trim().is_empty() {
                    Vec::new()
                } else {
                    let parsed: PersistedTrustedWorkspaces = serde_json::from_str(&raw).map_err(|e| {
                        format!(
                            "Malformed JSON in trusted workspaces config '{}': {e}",
                            config_path.display()
                        )
                    })?;
                    let loaded = match parsed {
                        PersistedTrustedWorkspaces::Versioned(file) => file.roots,
                        PersistedTrustedWorkspaces::LegacyList(list) => list,
                    };
                    deduplicate_loaded_roots(loaded)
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
        })
    }

    /// 返回当前受信任根目录列表快照。
    pub fn get_roots(&self) -> Vec<String> {
        self.lock_roots().clone()
    }

    /// 校验、规范化并新增一个受信任工作区根目录（原位去重并落盘）。
    pub fn add_root(&self, raw_path: &str) -> Result<Vec<String>, String> {
        let (canon_display, target_key) = canonicalize_existing_safe_dir(raw_path)?;
        let display_str = clean_display_path(&canon_display);

        let mut guard = self.lock_roots();
        let mut next = Vec::with_capacity(guard.len() + 1);
        let mut seen_keys: Vec<Vec<NormComponent>> = Vec::with_capacity(guard.len() + 1);
        let mut inserted = false;

        for existing in guard.iter() {
            let existing_key = match canonicalize_existing_safe_dir(existing) {
                Ok((_, key)) => key,
                Err(_) => match normalize_components(&strip_verbatim_prefix(Path::new(existing))) {
                    Ok(key) => key,
                    Err(_) => continue,
                },
            };
            if existing_key == target_key {
                if !inserted {
                    seen_keys.push(target_key.clone());
                    next.push(display_str.clone());
                    inserted = true;
                }
                continue;
            }
            if !seen_keys.iter().any(|k| k == &existing_key) {
                seen_keys.push(existing_key);
                next.push(existing.clone());
            }
        }

        if !inserted {
            next.push(display_str);
        }

        if *guard != next {
            self.persist_roots(&next)?;
            *guard = next.clone();
        }
        Ok(next)
    }

    /// 移除指定工作区根目录（按规范化路径匹配）并落盘。
    pub fn remove_root(&self, raw_path: &str) -> Result<Vec<String>, String> {
        let stripped = validate_basic_absolute_dir_syntax(raw_path)?;
        let target_key = match canonicalize_existing_safe_dir(raw_path) {
            Ok((_, key)) => key,
            Err(_) => normalize_components(&stripped)?,
        };

        let mut guard = self.lock_roots();
        let next: Vec<String> = guard
            .iter()
            .filter(|existing| {
                let existing_key = match canonicalize_existing_safe_dir(existing) {
                    Ok((_, key)) => key,
                    Err(_) => {
                        match normalize_components(&strip_verbatim_prefix(Path::new(existing))) {
                            Ok(key) => key,
                            Err(_) => return true,
                        }
                    }
                };
                existing_key != target_key
            })
            .cloned()
            .collect();

        if *guard != next {
            self.persist_roots(&next)?;
            *guard = next.clone();
        }
        Ok(next)
    }

    /// 校验目标路径本身及其祖先无越权符号链接/重解析点，且为受信任根目录自身或其安全子目录。
    pub fn is_path_trusted_or_child(&self, candidate: impl AsRef<Path>) -> Result<bool, String> {
        let raw = candidate
            .as_ref()
            .to_str()
            .ok_or_else(|| "Trusted workspace candidate path must be valid UTF-8".to_string())?;
        let (_cand_display, cand_key) = canonicalize_existing_safe_dir(raw)?;
        let roots_snapshot = self.get_roots();
        Ok(self.matches_verified_roots(&roots_snapshot, &cand_key))
    }

    /// 供 `project.create` 等尚待创建子路径使用：沿祖先回溯至最深已存在目录并做 `canonicalize`
    /// 与符号链接/重解析点检查，再按组件前缀验证是否位于受信任根目录内。
    pub fn is_path_or_existing_ancestor_trusted(
        &self,
        candidate: impl AsRef<Path>,
    ) -> Result<bool, String> {
        let raw = candidate
            .as_ref()
            .to_str()
            .ok_or_else(|| "Trusted workspace candidate path must be valid UTF-8".to_string())?;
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
                    cursor = cursor.parent().ok_or_else(|| {
                        format!(
                            "No existing ancestor directory for '{}'",
                            stripped.display()
                        )
                    })?;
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
            .ok_or_else(|| "Ancestor path must be valid UTF-8".to_string())?;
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

        let roots_snapshot = self.get_roots();
        Ok(self.matches_verified_roots(&roots_snapshot, &cand_key))
    }

    fn matches_verified_roots(&self, roots_snapshot: &[String], cand_key: &[NormComponent]) -> bool {
        for root_entry in roots_snapshot {
            // 每次判定都对持久化的受信任根目录重新做安全校验（防落盘后被外部替换成 Junction/Symlink）。
            let Ok((_, root_key)) = canonicalize_existing_safe_dir(root_entry) else {
                continue;
            };
            if is_components_prefix(&root_key, cand_key) {
                return true;
            }
        }
        false
    }

    fn persist_roots(&self, roots: &[String]) -> Result<(), String> {
        let Some(config_path) = self.config_path.as_deref() else {
            return Ok(());
        };
        assert_no_symlink_or_reparse_in_scope(config_path, None)?;
        if let Some(parent) = config_path.parent() {
            assert_no_symlink_or_reparse_in_scope(parent, None)?;
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create trusted workspaces config dir '{}': {e}",
                    parent.display()
                )
            })?;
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
            .map_err(|e| format!("Failed to serialize trusted workspaces config: {e}"))?;
        serialized.push('\n');
        write_atomic_physical_bytes(config_path, serialized.as_bytes())
    }

    fn lock_roots(&self) -> std::sync::MutexGuard<'_, Vec<String>> {
        match self.roots.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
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
mod tests {
    use super::*;
    use std::fs;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-trusted-ws-{prefix}-{}-{}",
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

    #[cfg(windows)]
    fn create_dir_junction(link: &Path, target: &Path) -> bool {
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

    #[test]
    fn rejects_empty_relative_traversal_control_and_filesystem_roots() {
        let store = TrustedWorkspacesStore::in_memory();

        for invalid in [
            "",
            "   ",
            "\0",
            "C:\\work\n",
            "rel/dir",
            "./here",
            "../escape",
            r"C:\a\..\b",
        ] {
            let add_err = store
                .add_root(invalid)
                .expect_err(&format!("add_root must reject `{invalid}`"));
            assert!(!add_err.is_empty());
            let check_err = store
                .is_path_trusted_or_child(invalid)
                .expect_err(&format!("is_path_trusted_or_child must reject `{invalid}`"));
            assert!(!check_err.is_empty());
        }

        #[cfg(windows)]
        {
            for root in [r"C:\", "C:/", r"\\?\C:\", "C:rel", r"\\server\share", r"\\.\C:\work"] {
                let err = store
                    .add_root(root)
                    .expect_err(&format!("add_root must reject `{root}`"));
                assert!(!err.is_empty());
                assert!(
                    store.is_path_trusted_or_child(root).is_err(),
                    "is_path_trusted_or_child must reject `{root}`"
                );
            }
        }

        #[cfg(not(windows))]
        {
            assert!(store.add_root("/").is_err());
            assert!(store.is_path_trusted_or_child("/").is_err());
        }
    }

    #[test]
    fn rejects_missing_path_and_regular_files() {
        let tmp = TempDir::new("non-dir");
        let missing = tmp.path().join("missing");
        let file = tmp.path().join("note.md");
        fs::write(&file, "# hello").unwrap();

        let store = TrustedWorkspacesStore::in_memory();
        let err_missing = store.add_root(&missing.to_string_lossy()).unwrap_err();
        assert!(err_missing.contains("does not exist"), "{err_missing}");

        let err_file = store.add_root(&file.to_string_lossy()).unwrap_err();
        assert!(err_file.contains("directory"), "{err_file}");

        assert!(store.is_path_trusted_or_child(&missing).is_err());
        assert!(store.is_path_trusted_or_child(&file).is_err());
    }

    #[test]
    fn prevents_prefix_spoofing_across_sibling_directories() {
        let tmp = TempDir::new("prefix-boundary");
        let proj = tmp.path().join("proj");
        let proj_child = proj.join("book-1");
        let proj2 = tmp.path().join("proj2");
        let proj2_child = proj2.join("book-2");
        fs::create_dir_all(&proj_child).unwrap();
        fs::create_dir_all(&proj2_child).unwrap();

        let store = TrustedWorkspacesStore::in_memory();
        store
            .add_root(&proj.to_string_lossy())
            .expect("add proj root");

        assert_eq!(store.is_path_trusted_or_child(&proj).unwrap(), true);
        assert_eq!(store.is_path_trusted_or_child(&proj_child).unwrap(), true);
        assert_eq!(store.is_path_trusted_or_child(&proj2).unwrap(), false);
        assert_eq!(store.is_path_trusted_or_child(&proj2_child).unwrap(), false);

        // 直接断言 POSIX 与 Windows 风格路径组件边界前缀（/work vs /work2，C:\proj vs C:\proj2）
        assert!(is_component_prefix_path(Path::new("/work"), Path::new("/work")).unwrap());
        assert!(is_component_prefix_path(Path::new("/work"), Path::new("/work/sub")).unwrap());
        assert!(!is_component_prefix_path(Path::new("/work"), Path::new("/work2")).unwrap());
        assert!(!is_component_prefix_path(Path::new("/work"), Path::new("/work2/sub")).unwrap());

        #[cfg(windows)]
        {
            assert!(!is_component_prefix_path(Path::new(r"C:\proj"), Path::new(r"C:\proj2")).unwrap());
            assert!(is_component_prefix_path(
                Path::new(r"\\?\C:\Proj"),
                Path::new("c:/proj/Book1")
            )
            .unwrap());
        }
    }

    #[test]
    fn deduplicates_normalizes_and_persists_across_reload() {
        let tmp = TempDir::new("persist");
        let config_file = tmp.path().join("config").join("trusted-workspaces.json");
        let root_dir = tmp.path().join("WorkspaceA");
        fs::create_dir_all(&root_dir).unwrap();

        let store =
            TrustedWorkspacesStore::load_or_new(config_file.clone()).expect("load fresh store");
        assert!(store.get_roots().is_empty());

        let first = store
            .add_root(&root_dir.to_string_lossy())
            .expect("add root");
        assert_eq!(first.len(), 1);
        assert!(!first[0].starts_with(r"\\?\"));

        let with_trailing = format!("{}/", root_dir.to_string_lossy().replace('\\', "/"));
        let second = store.add_root(&with_trailing).expect("dedup root");
        assert_eq!(second.len(), 1, "duplicate root must deduplicate in-place");

        #[cfg(windows)]
        {
            let upper = root_dir.to_string_lossy().to_uppercase();
            let third = store
                .add_root(&format!(r"\\?\{upper}"))
                .expect("dedup case + verbatim");
            assert_eq!(third.len(), 1);
            assert_eq!(
                store
                    .is_path_trusted_or_child(format!(
                        r"\\?\{}",
                        root_dir.to_string_lossy().to_lowercase()
                    ))
                    .unwrap(),
                true
            );
        }

        drop(store);

        let reloaded = TrustedWorkspacesStore::load_or_new(config_file.clone())
            .expect("reload persisted store");
        assert_eq!(reloaded.get_roots(), first);
        assert_eq!(reloaded.is_path_trusted_or_child(&root_dir).unwrap(), true);

        let after_remove = reloaded.remove_root(&with_trailing).expect("remove root");
        assert!(after_remove.is_empty());

        let reloaded_after_remove =
            TrustedWorkspacesStore::load_or_new(config_file).expect("reload after remove");
        assert!(reloaded_after_remove.get_roots().is_empty());
    }

    #[test]
    fn allows_removing_deleted_root_and_checks_ancestor_for_new_paths() {
        let tmp = TempDir::new("deleted-and-ancestor");
        let config_file = tmp.path().join("trusted-workspaces.json");
        let workspace = tmp.path().join("workspace");
        let sibling = tmp.path().join("workspace2");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&sibling).unwrap();

        let store = TrustedWorkspacesStore::load_or_new(config_file).unwrap();
        store.add_root(&workspace.to_string_lossy()).unwrap();

        let future_child = workspace.join("author-sub").join("novel-1");
        assert_eq!(
            store.is_path_or_existing_ancestor_trusted(&future_child).unwrap(),
            true
        );
        assert_eq!(
            store
                .is_path_or_existing_ancestor_trusted(sibling.join("novel-2"))
                .unwrap(),
            false
        );

        // 删除磁盘目录后仍应能从白名单移除该失效条目
        fs::remove_dir_all(&workspace).unwrap();
        assert!(store.is_path_trusted_or_child(&workspace).is_err());
        let after_remove = store.remove_root(&workspace.to_string_lossy()).unwrap();
        assert!(after_remove.is_empty());
    }

    #[test]
    fn rejects_symlinks_and_windows_junctions() {
        let tmp = TempDir::new("symlink-junction");
        let outside = tmp.path().join("outside");
        let trusted = tmp.path().join("trusted");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&trusted).unwrap();

        let linked_root = tmp.path().join("linked_root");
        let linked_child = trusted.join("linked_child");

        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &linked_root).is_ok()
            && std::os::unix::fs::symlink(&outside, &linked_child).is_ok();
        #[cfg(windows)]
        let created = create_dir_junction(&linked_root, &outside)
            && create_dir_junction(&linked_child, &outside);

        assert!(created, "test requires symlink/junction creation");

        let store = TrustedWorkspacesStore::in_memory();
        let add_err = store
            .add_root(&linked_root.to_string_lossy())
            .expect_err("symlink/junction root must be rejected");
        assert!(
            add_err.contains("symlink") || add_err.contains("reparse"),
            "unexpected error: {add_err}"
        );

        store
            .add_root(&trusted.to_string_lossy())
            .expect("add clean trusted root");
        assert!(
            store.is_path_trusted_or_child(&linked_child).is_err(),
            "junction/symlink child inside trusted root must be rejected"
        );
        assert!(
            store.is_path_trusted_or_child(&linked_root).is_err(),
            "junction/symlink root must be rejected"
        );
        assert_eq!(store.is_path_trusted_or_child(&outside).unwrap(), false);

        #[cfg(windows)]
        {
            let _ = fs::remove_dir(&linked_root);
            let _ = fs::remove_dir(&linked_child);
        }
    }

    #[test]
    fn load_rejects_corrupt_json_without_clobbering_file() {
        let tmp = TempDir::new("corrupt");
        let config_file = tmp.path().join("trusted-workspaces.json");
        fs::write(&config_file, "{ invalid json").unwrap();

        let err = TrustedWorkspacesStore::load_or_new(config_file.clone()).unwrap_err();
        assert!(err.contains("Malformed JSON"), "{err}");
        assert_eq!(fs::read_to_string(&config_file).unwrap(), "{ invalid json");
    }

    #[test]
    fn paths_refer_to_same_project_handles_slashes_case_verbatim_and_rejects_traversal_or_junctions() {
        let tmp = TempDir::new("same-project");
        let real_a = tmp.path().join("BookOne");
        let real_b = tmp.path().join("BookTwo");
        fs::create_dir_all(&real_a).unwrap();
        fs::create_dir_all(&real_b).unwrap();

        let real_a_slash = real_a.to_string_lossy().replace('\\', "/") + "/";
        assert!(paths_refer_to_same_project(
            &real_a.to_string_lossy(),
            &real_a_slash
        ));
        assert!(!paths_refer_to_same_project(
            &real_a.to_string_lossy(),
            &real_b.to_string_lossy()
        ));

        #[cfg(windows)]
        {
            let upper_mock = r"C:\Work\MockNovel\";
            let lower_mock = r"\\?\c:/work/mocknovel";
            assert!(paths_refer_to_same_project(upper_mock, lower_mock));
            assert!(!paths_refer_to_same_project(
                r"C:\Work\BookA",
                r"C:\Work\BookB"
            ));
            let verb_real = format!(r"\\?\{}", real_a.to_string_lossy());
            assert!(paths_refer_to_same_project(
                &verb_real,
                &real_a_slash.to_lowercase()
            ));

            let linked = tmp.path().join("linked_book");
            if create_dir_junction(&linked, &real_a) {
                assert!(!paths_refer_to_same_project(
                    &real_a.to_string_lossy(),
                    &linked.to_string_lossy()
                ));
                let _ = fs::remove_dir(&linked);
            }
        }

        assert!(!paths_refer_to_same_project("", "/tmp/a"));
        assert!(!paths_refer_to_same_project(
            &real_a.to_string_lossy(),
            &format!("{}/../BookOne", real_a.to_string_lossy())
        ));
    }
}
