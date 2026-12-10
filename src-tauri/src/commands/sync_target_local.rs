// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 本地文件夹传输目标实现与目录安全校验（自 `sync_target.rs` 剥离）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::sync_target::{
    assert_remote_key_allowed, SyncTarget, SyncTestResult, REMOTE_MANIFEST_FILE,
};
use super::sync_target_github::verify_manifest_digest;
use super::sync_target_webdav::SYNC_MAX_BLOB_BYTES;

pub(crate) const LOCAL_WALK_MAX_DEPTH: usize = 64;

// ── G2a：本地文件夹传输目标（第三种传输实现）──────────────────────────────────
//
// 定位：与 [`WebDavTarget`] / [`GitHubTarget`] 并列的第三种传输实现，同样只实现
// [`SyncTarget`] 三原语（list / get / put），所以推送 / 拉取 / 冲突裁决零改动地复用。
// 写入通道沿用 `commands::fs` 的直读写语义（`std::fs`，不经 HTTP）。
// 真值边界不变：目标目录里的副本**永不**是真值；对象键仍经 [`assert_remote_key_allowed`]。

/// 配置里选择本地文件夹传输目标的 `endpoint` 字面量（前端 `RawSyncConfig.endpoint`）。
pub const LOCAL_ENDPOINT: &str = "local";

/// 本地文件夹传输块（`endpoint == "local"` 时必填）。
///
/// 线上字段是 camelCase（`localPath`），同时接受 snake_case 别名——前端
/// `RawSyncConfig` 用 `localPath`，Rust 内部字段名保持 snake_case。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LocalFolderConfig {
    /// 目标目录绝对路径（用户在「本地文件夹」目标里选定的目录）。
    #[serde(alias = "local_path")]
    pub local_path: String,
}

/// `endpoint` 是否选择了本地文件夹传输目标（大小写与首尾空白不敏感）。
pub fn is_local_endpoint(endpoint: &str) -> bool {
    endpoint.trim().eq_ignore_ascii_case(LOCAL_ENDPOINT)
}

pub(crate) fn assert_sync_path_chain_has_no_symlink(
    path: &Path,
    label: &str,
) -> Result<(), String> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.as_os_str().is_empty() {
            break;
        }
        #[cfg(target_os = "macos")]
        if candidate == Path::new("/var")
            || candidate == Path::new("/tmp")
            || candidate == Path::new("/etc")
        {
            current = candidate.parent();
            continue;
        }
        match fs::symlink_metadata(candidate) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "[sync_target] {label} must not contain symlink or reparse point: {}",
                        candidate.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "[sync_target] failed to inspect {label} '{}': {e}",
                    candidate.display()
                ));
            }
        }
        current = candidate.parent();
    }
    Ok(())
}

/// 检查目标目录是否落入任一真实项目根（含 `.novel/` 子目录）下的受保护数据区
/// （`QM/`、`wiki/`、`.novel/`、`.niko-buddy/`、`canon/`）。
pub(crate) fn is_inside_project_protected_data_zone(path: &Path) -> bool {
    let mut cur: Option<&Path> = Some(path);
    while let Some(dir) = cur {
        if let Some(parent) = dir.parent() {
            if parent.join(".novel").is_dir() {
                if let Some(seg) = dir.file_name().and_then(|s| s.to_str()) {
                    if seg.eq_ignore_ascii_case("QM")
                        || seg.eq_ignore_ascii_case("wiki")
                        || seg.eq_ignore_ascii_case(".novel")
                        || seg.eq_ignore_ascii_case(".niko-buddy")
                        || seg.eq_ignore_ascii_case("canon")
                    {
                        return true;
                    }
                }
            }
        }
        cur = dir.parent();
    }
    false
}

/// 本地文件夹配置校验（**配置期**门禁，纯函数）。返回归一化后的目标目录。
///
/// 关键一条：`credential_ref` 必须为空。本地文件夹不需要任何凭据，把凭据引用配给
/// 本地目标会让 UI 露出整段凭据链（B4 要求本地目标隐藏凭据行），因此在配置期就拒绝。
pub fn validate_local_config(
    config: &LocalFolderConfig,
    credential_ref: &str,
) -> Result<PathBuf, String> {
    let raw = config.local_path.trim();
    if raw.is_empty() {
        return Err("[sync_target] local localPath must not be empty".to_string());
    }
    if config
        .local_path
        .chars()
        .any(|c| c == '\0' || c.is_control())
    {
        return Err(
            "[sync_target] local localPath must not contain control characters".to_string(),
        );
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(format!(
            "[sync_target] local localPath must be an absolute directory path: {raw}"
        ));
    }
    for segment in raw.split(['/', '\\']) {
        if segment == ".." {
            return Err(format!(
                "[sync_target] local localPath must not contain '..': {raw}"
            ));
        }
    }
    assert_sync_path_chain_has_no_symlink(&path, "local localPath")?;
    if is_inside_project_protected_data_zone(&path)
        || fs::canonicalize(&path)
            .ok()
            .is_some_and(|canon| is_inside_project_protected_data_zone(&canon))
    {
        return Err(format!(
            "[sync_target] local localPath must not target a protected project data directory: {raw}"
        ));
    }
    if !credential_ref.trim().is_empty() {
        return Err(
            "[sync_target] endpoint=local requires an empty credential_ref (a local folder needs no credentials)"
                .to_string(),
        );
    }
    Ok(path)
}

/// 运行期本地同步目录作用域门禁：强制受控工作区候选校验与 FsScope 授权校验，
/// 防止恶意 `.niko-buddy/sync-config.json` 指向作用域外任意目录或敏感路径。
pub fn assert_local_target_scope(
    root: &Path,
    access: crate::fs_scope::Access,
) -> Result<(), String> {
    crate::fs_scope::assert_safe_workspace_root_candidate(root)?;
    crate::fs_scope::assert_path(root, access)?;
    Ok(())
}

/// 本地文件夹传输目标（文件拷贝 + manifest content_hash 写后比对）。
pub struct LocalFolderTarget {
    root: PathBuf,
}

impl LocalFolderTarget {
    /// 由配置构造（不做 I/O；配置期校验先行）。
    pub fn new(config: &LocalFolderConfig, credential_ref: &str) -> Result<Self, String> {
        Ok(LocalFolderTarget {
            root: validate_local_config(config, credential_ref)?,
        })
    }

    /// 直接以目录构造（供调度器 / 单测使用；调用方已保证路径合法）。
    pub fn at_root(root: PathBuf) -> Self {
        LocalFolderTarget { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 对象键 → 目标目录内的绝对路径。
    ///
    /// 键守卫（[`assert_remote_key_allowed`]）在**触碰文件系统之前**执行：拒绝绝对路径、
    /// `..`、反斜杠与真值面路径段，因此 `join` 之后不可能逃出 `root`。
    fn resolve(&self, key: &str) -> Result<PathBuf, String> {
        assert_remote_key_allowed(key)?;
        Ok(self.root.join(key.trim_start_matches('/')))
    }
}

impl SyncTarget for LocalFolderTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        assert_local_target_scope(&self.root, crate::fs_scope::Access::Read)?;
        let root = self.root.clone();
        let prefix = path.trim_matches('/').to_string();
        tokio::task::spawn_blocking(move || {
            if crate::agent_gate_policy::is_symlink_or_reparse_point(&root) {
                return Err(format!(
                    "[sync_target] local target root must not be a symlink: {}",
                    root.display()
                ));
            }
            // 目标目录尚不存在 = 空目标（首次推送时才会创建），不是错误。
            if !root.is_dir() {
                return Ok(Vec::new());
            }
            let mut objects: Vec<String> = Vec::new();
            let walker = walkdir::WalkDir::new(&root)
                .follow_links(false)
                .max_depth(LOCAL_WALK_MAX_DEPTH)
                .into_iter()
                .filter_entry(|e| {
                    e.depth() == 0
                        || (!e.path_is_symlink()
                            && !crate::agent_gate_policy::is_symlink_or_reparse_point(e.path()))
                });
            for entry in walker {
                let entry = entry.map_err(|e| format!("[sync_target] local walk failed: {e}"))?;
                if entry.path_is_symlink()
                    || crate::agent_gate_policy::is_symlink_or_reparse_point(entry.path())
                    || !entry.file_type().is_file()
                {
                    continue;
                }
                let relative = entry
                    .path()
                    .strip_prefix(&root)
                    .map_err(|e| format!("[sync_target] local strip_prefix failed: {e}"))?;
                let key = relative.to_string_lossy().replace('\\', "/");
                if prefix.is_empty() || key == prefix || key.starts_with(&format!("{prefix}/")) {
                    objects.push(key);
                }
            }
            objects.sort();
            objects.dedup();
            Ok(objects)
        })
        .await
        .map_err(|e| format!("[sync_target] local list task join error: {e}"))?
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        assert_local_target_scope(&self.root, crate::fs_scope::Access::Read)?;
        let root = self.root.clone();
        let source = self.resolve(path)?;
        crate::fs_scope::assert_path(&source, crate::fs_scope::Access::Read)?;
        tokio::task::spawn_blocking(move || {
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(&root, &source)?;
            let meta = fs::symlink_metadata(&source).map_err(|e| {
                format!("[sync_target] local read {} failed: {e}", source.display())
            })?;
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                || !meta.is_file()
            {
                return Err(format!(
                    "[sync_target] local source is not a regular file: {}",
                    source.display()
                ));
            }
            if meta.len() > SYNC_MAX_BLOB_BYTES as u64 {
                return Err(format!(
                    "[sync_target] local object {} exceeds {SYNC_MAX_BLOB_BYTES} bytes",
                    source.display()
                ));
            }
            fs::read(&source)
                .map_err(|e| format!("[sync_target] local read {} failed: {e}", source.display()))
        })
        .await
        .map_err(|e| format!("[sync_target] local get task join error: {e}"))?
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        assert_local_target_scope(&self.root, crate::fs_scope::Access::Write)?;
        let root = self.root.clone();
        let destination = self.resolve(path)?;
        crate::fs_scope::assert_path(&destination, crate::fs_scope::Access::Write)?;
        let payload = bytes.to_vec();
        let verify_manifest = path.ends_with(REMOTE_MANIFEST_FILE);
        tokio::task::spawn_blocking(move || {
            assert_sync_path_chain_has_no_symlink(&root, "local target root")?;
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(&root, &destination)?;
            let _mutation = crate::commands::fs::lock_file_mutations()?;
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!(
                        "[sync_target] local create {} failed: {e}",
                        parent.display()
                    )
                })?;
            }
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(&root, &destination)?;
            crate::commands::fs::write_atomic_physical_bytes(&destination, &payload).map_err(
                |e| {
                    format!(
                        "[sync_target] local write {} failed: {e}",
                        destination.display()
                    )
                },
            )?;
            // manifest 是提交点：写完必须读回比对 content_hash（写成功 ≠ 内容正确）。
            if verify_manifest {
                let read_back = fs::read(&destination)
                    .map_err(|e| format!("[sync_target] local read-back failed: {e}"))?;
                verify_manifest_digest(&payload, &read_back)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("[sync_target] local put task join error: {e}"))?
    }
}

/// 本地文件夹目标的连接测试：本地目标**不需要凭据**，所以 `credential_available`
/// 恒为 true（不把「凭据库不可用」误报成本地目标不可用）。
pub(crate) async fn local_test(
    local: &LocalFolderConfig,
    credential_ref: &str,
) -> Result<SyncTestResult, String> {
    let root = validate_local_config(local, credential_ref)?;
    assert_local_target_scope(&root, crate::fs_scope::Access::Read)?;
    let root_for_probe = root.clone();
    let (exists, creatable) = tokio::task::spawn_blocking(move || {
        let exists = root_for_probe.is_dir();
        let creatable = root_for_probe
            .parent()
            .is_some_and(|parent| parent.is_dir());
        Ok::<(bool, bool), String>((exists, creatable))
    })
    .await
    .map_err(|e| format!("[sync_target] local_test blocking task join error: {e}"))??;

    let target = LocalFolderTarget::at_root(root.clone());
    // DEF-061: 目录存在但 target.list("") 读取失败时 fail-closed 返回 ok=false / reachable=false，
    // 禁止把权限/I/O 错误吞成 object_count=0 的“健康空目录”。
    let (ok, reachable, object_count, message) = if exists {
        match target.list("").await {
            Ok(objects) => (
                true,
                true,
                objects.len(),
                "[sync_target] local folder reachable".to_string(),
            ),
            Err(err) => (
                false,
                false,
                0,
                format!("[sync_target] local folder unreadable: {err}"),
            ),
        }
    } else if creatable {
        (
            true,
            false,
            0,
            "[sync_target] local folder does not exist yet; it will be created on the first push"
                .to_string(),
        )
    } else {
        (
            false,
            false,
            0,
            format!(
                "[sync_target] local folder parent does not exist: {}",
                root.display()
            ),
        )
    };
    Ok(SyncTestResult {
        ok,
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: root.to_string_lossy().replace('\\', "/"),
        credential_available: true,
        reachable,
        object_count,
        message,
    })
}
