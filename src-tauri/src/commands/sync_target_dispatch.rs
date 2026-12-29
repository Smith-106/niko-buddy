// SPDX-License-Identifier: MIT

//! 同步传输目标抽象与三实现收敛分派（从 `sync_target.rs` 拆分）。

use std::future::Future;
use std::path::Path;
use std::pin::Pin;

use crate::err_ctx::OptionCtxExt;

use super::{
    assert_local_target_scope, open_target_file, GitHubTarget, LocalFolderTarget, SyncConfigFile,
    WebDavTarget,
};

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

pub(super) trait SyncTargetDyn: Sync {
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

pub(super) async fn open_and_build_target(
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
