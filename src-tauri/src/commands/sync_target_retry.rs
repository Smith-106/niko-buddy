// SPDX-License-Identifier: GPL-3.0-only

//! 云同步网络退避重试器（SRE-06）与备份 ZIP 快照安全投影/兜底提取器（BUG-02）。
//!
//! 仅由 `sync_target` 子模块内部挂载，同时供 `sync_target_webdav`、`sync_target_github`
//! 与 `snapshot_timemachine` 复用，确保拉回投影层与时间机器历史兼容层共用同一套
//! Zip Slip、条目数、单文件/总量上限与 JSON 完整性防线。

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::canon::archive;
use crate::commands::sync_target::{REMOTE_BLOCKS_DIR, REMOTE_MANIFEST_FILE};
use crate::commands::sync_target_config::assert_artifact_outside_protected_data_zone;
use crate::commands::sync_target_decision::assert_local_target_allowed;
use crate::commands::sync_target_local::LOCAL_WALK_MAX_DEPTH;
use crate::err_ctx::ResultCtxExt;
use crate::snapshot_timemachine::{PROJECTION_STATUS_FILE, STATUS_FILE, WORLD_STATE_FILES};

// ── SRE-06：确定性指数退避重试器 ───────────────────────────────────────────

/// 默认最大尝试次数（首试 + 2 次退避重试）。
pub(crate) const DEFAULT_RETRY_MAX_ATTEMPTS: usize = 3;
/// 默认首次退避基础时长（毫秒；后续按 2^(attempt-1) 指数退避）。
pub(crate) const DEFAULT_RETRY_BASE_DELAY_MS: u64 = 200;

/// 同步传输层重试策略（支持单测注入 `base_delay_ms = 0` 瞬时完成）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RetryPolicy {
    pub(crate) max_attempts: usize,
    pub(crate) base_delay_ms: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: DEFAULT_RETRY_MAX_ATTEMPTS,
            base_delay_ms: DEFAULT_RETRY_BASE_DELAY_MS,
        }
    }
}

impl RetryPolicy {
    #[cfg(test)]
    pub(crate) const fn new(max_attempts: usize, base_delay_ms: u64) -> Self {
        Self {
            max_attempts,
            base_delay_ms,
        }
    }
}

/// 单次尝试的判定结果：成功结束、可重试瞬态失败、或立即终止的不可重试失败。
pub(crate) enum RetryStep<T, E> {
    Done(T),
    Retry(E),
    FailFast(E),
}

/// HTTP 状态码是否属于可重试瞬态错误（仅 429 与 5xx；401/403/404 等立即 fail-fast）。
pub(crate) fn is_retryable_http_status(status: u16) -> bool {
    status == 429 || (500..600).contains(&status)
}

/// `reqwest::Error` 是否属于可重试的瞬态网络/连接/超时错误。
pub(crate) fn is_retryable_reqwest_error(err: &reqwest::Error) -> bool {
    !err.is_builder()
        && !err.is_redirect()
        && !err.is_decode()
        && (err.is_timeout() || err.is_connect() || err.is_request() || err.is_body())
}

/// 计算第 `failed_attempt_index`（从 0 起）次失败后的指数退避等待时长。
pub(crate) fn retry_backoff_delay(base_delay_ms: u64, failed_attempt_index: usize) -> Duration {
    let shift = failed_attempt_index.min(10) as u32;
    let factor = 1u64 << shift;
    Duration::from_millis(base_delay_ms.saturating_mul(factor))
}

/// 轻量、确定性可测的指数退避异步重试器。
///
/// - 最多尝试 `max_attempts.max(1)` 次。
/// - 仅对 [`RetryStep::Retry`] 重试；[`RetryStep::FailFast`] 立即返回，不做额外尝试。
/// - `base_delay_ms == 0` 时跳过 `sleep`，保证单元测试零耗时确定性执行。
pub(crate) async fn retry_async_with_backoff<T, E, F, Fut>(
    max_attempts: usize,
    base_delay_ms: u64,
    mut op: F,
) -> Result<T, E>
where
    F: FnMut(usize) -> Fut,
    Fut: Future<Output = RetryStep<T, E>>,
{
    let attempts = max_attempts.max(1);
    let mut attempt = 1usize;
    loop {
        match op(attempt).await {
            RetryStep::Done(value) => return Ok(value),
            RetryStep::FailFast(err) => return Err(err),
            RetryStep::Retry(err) => {
                if attempt >= attempts {
                    return Err(err);
                }
                let delay = retry_backoff_delay(base_delay_ms, attempt - 1);
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                attempt += 1;
            }
        }
    }
}

// ── BUG-02：备份 ZIP 安全提取与快照投影 ─────────────────────────────────────

/// 单份备份 ZIP 允许扫描的最大条目总数。
pub(crate) const MAX_SNAPSHOT_ZIP_ENTRIES: usize = 4_096;
/// 单个状态 JSON 文件允许解压的最大字节数（16 MiB）。
pub(crate) const MAX_SNAPSHOT_ZIP_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// 单份备份 ZIP 提取白名单状态文件的累计最大字节数（64 MiB）。
pub(crate) const MAX_SNAPSHOT_ZIP_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
/// 远端快照 `manifest.json` 读取上限（4 MiB）。
const MAX_REMOTE_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

/// ZIP 安全提取限额（支持单测注入极小阈值以验证超限拦截）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ZipExtractLimits {
    pub(crate) max_entries: usize,
    pub(crate) max_file_bytes: u64,
    pub(crate) max_total_bytes: u64,
}

impl Default for ZipExtractLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_SNAPSHOT_ZIP_ENTRIES,
            max_file_bytes: MAX_SNAPSHOT_ZIP_FILE_BYTES,
            max_total_bytes: MAX_SNAPSHOT_ZIP_TOTAL_BYTES,
        }
    }
}

/// 文件名是否位于 TimeMachine 允许还原的白名单状态文件集合内。
pub(crate) fn is_whitelisted_state_filename(name: &str) -> bool {
    let status_name = STATUS_FILE.rsplit('/').next().unwrap_or("status.json");
    let proj_name = PROJECTION_STATUS_FILE
        .rsplit('/')
        .next()
        .unwrap_or("projection-status.json");
    if name == status_name || name == proj_name {
        return true;
    }
    WORLD_STATE_FILES
        .iter()
        .any(|(_, candidates)| candidates.contains(&name))
}

/// 校验单个 ZIP 条目路径：阻断 Zip Slip（`..`）、绝对路径、反斜杠、盘符/ADS 冒号与控制字符。
pub(crate) fn validate_zip_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains(':')
        || name.ends_with("//")
        || name.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "[sync_target] security: zip entry '{name}' contains illegal path characters or absolute prefix"
        ));
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    if trimmed.is_empty() {
        return Err(format!(
            "[sync_target] security: zip entry '{name}' has empty path"
        ));
    }
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!(
                "[sync_target] security: zip entry '{name}' contains path traversal segment '{segment}'"
            ));
        }
    }
    Ok(())
}

/// 将已通过 Zip Slip 校验的条目路径映射到 `(逻辑项目桶, 快照根目标文件名)`。
///
/// 兼容三类 QMAI 备份包结构：
/// - `.novel/<state>.json`（单项目直打结构）
/// - `status/status.json`（`canon/export.rs` 单项目导出结构）
/// - `projects/<project_id>/.novel/<state>.json`（`commands/backup.rs` 全量/项目备份结构）
fn classify_zip_state_entry(name: &str) -> Option<(String, String)> {
    if name.ends_with('/') {
        return None;
    }
    let segments: Vec<&str> = name.split('/').collect();
    match segments.as_slice() {
        [".novel", file] if is_whitelisted_state_filename(file) => {
            Some((String::new(), (*file).to_string()))
        }
        ["status", "status.json"] => Some(("status".to_string(), "status.json".to_string())),
        ["projects", project_id, ".novel", file]
            if crate::agent_gate_policy::validate_safe_single_segment(
                project_id,
                "zip project id",
            )
            .is_ok()
                && is_whitelisted_state_filename(file) =>
        {
            Some((format!("projects/{project_id}"), (*file).to_string()))
        }
        _ => None,
    }
}

/// 确定性选择唯一项目状态桶，避免多项目备份包中的不同项目状态文件混写到同一快照根目录。
fn select_state_bucket(
    mut buckets: BTreeMap<String, BTreeMap<String, Vec<u8>>>,
) -> BTreeMap<String, Vec<u8>> {
    if let Some(direct) = buckets.remove("") {
        return direct;
    }
    if let Some(canon_status) = buckets.remove("status") {
        return canon_status;
    }
    if buckets.is_empty() {
        return BTreeMap::new();
    }
    if buckets.len() > 1 {
        log::warn!(
            "[sync_target] backup zip contains {} project state buckets; selecting first deterministic bucket with status.json",
            buckets.len()
        );
    }
    let chosen_key = buckets
        .iter()
        .find(|(_, files)| files.contains_key("status.json"))
        .or_else(|| buckets.iter().next())
        .map(|(k, _)| k.clone());
    chosen_key
        .and_then(|key| buckets.remove(&key))
        .unwrap_or_default()
}

/// 安全解析单个块文件：非 ZIP 块静默返回空映射；合法 ZIP 块则严格执行 Zip Slip、
/// 条目数、单文件/总量上限与 JSON 合法性防线，提取白名单状态文件到内存。
pub(crate) fn extract_whitelisted_state_files_from_zip_file(
    zip_path: &Path,
    limits: ZipExtractLimits,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    if crate::agent_gate_policy::check_symlink_or_reparse_point(zip_path)? {
        return Err(format!(
            "[sync_target] security: refusing to read symlink zip block: {}",
            zip_path.display()
        ));
    }
    let file = fs::File::open(zip_path).ctx_fmt(format_args!(
        "[sync_target] open block '{}' failed",
        zip_path.display()
    ))?;
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(err) => {
            log::debug!(
                "[sync_target] block '{}' is not a zip backup archive, skipping state projection: {err}",
                zip_path.display()
            );
            return Ok(BTreeMap::new());
        }
    };

    if archive.len() > limits.max_entries {
        return Err(format!(
            "[sync_target] security: zip entry count {} exceeds limit {}",
            archive.len(),
            limits.max_entries
        ));
    }

    let names: Vec<String> = archive
        .file_names()
        .map(|res| res.map(|s| s.into_owned()))
        .collect::<Result<Vec<_>, _>>()
        .ctx("[sync_target] security: zip contains invalid entry name")?;
    for name in &names {
        validate_zip_entry_name(name)?;
    }

    let mut buckets: BTreeMap<String, BTreeMap<String, Vec<u8>>> = BTreeMap::new();
    let mut seen_per_bucket: BTreeMap<String, HashSet<String>> = BTreeMap::new();
    let mut total_extracted: u64 = 0;

    for (index, name) in names.iter().enumerate() {
        let Some((bucket_key, target_file)) = classify_zip_state_entry(name) else {
            continue;
        };
        let lower_name = target_file.to_ascii_lowercase();
        if !seen_per_bucket
            .entry(bucket_key.clone())
            .or_default()
            .insert(lower_name)
        {
            return Err(format!(
                "[sync_target] security: zip contains duplicate state entry '{name}'"
            ));
        }

        let zf = archive
            .by_index(index)
            .ctx_fmt(format_args!("[sync_target] open zip entry '{name}' failed"))?;
        let declared_size = zf.size();
        if declared_size > limits.max_file_bytes {
            return Err(format!(
                "[sync_target] security: zip entry '{name}' declared size {declared_size} exceeds single-file limit {}",
                limits.max_file_bytes
            ));
        }
        let remaining = limits.max_total_bytes.saturating_sub(total_extracted);
        if declared_size > remaining {
            return Err(format!(
                "[sync_target] security: zip entry '{name}' declared size {declared_size} exceeds total limit {}",
                limits.max_total_bytes
            ));
        }

        let effective_limit = limits.max_file_bytes.min(remaining);
        let mut buf = Vec::new();
        std::io::Read::take(zf, effective_limit.saturating_add(1))
            .read_to_end(&mut buf)
            .ctx_fmt(format_args!("[sync_target] read zip entry '{name}' failed"))?;
        let actual_size = buf.len() as u64;
        if actual_size > limits.max_file_bytes {
            return Err(format!(
                "[sync_target] security: zip entry '{name}' actual size exceeds single-file limit {}",
                limits.max_file_bytes
            ));
        }
        if actual_size > remaining {
            return Err(format!(
                "[sync_target] security: zip total extracted size exceeds limit {}",
                limits.max_total_bytes
            ));
        }
        total_extracted = total_extracted.saturating_add(actual_size);

        let text = std::str::from_utf8(&buf).map_err(|e| {
            format!("[sync_target] security: zip state entry '{name}' is not valid UTF-8: {e}")
        })?;
        serde_json::from_str::<serde_json::Value>(text).map_err(|e| {
            format!("[sync_target] security: zip state entry '{name}' is invalid JSON: {e}")
        })?;
        buckets
            .entry(bucket_key)
            .or_default()
            .insert(target_file, buf);
    }

    Ok(select_state_bucket(buckets))
}

fn stream_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).ctx_fmt(format_args!(
        "[sync_target] open block '{}' failed",
        path.display()
    ))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).ctx_fmt(format_args!(
            "[sync_target] read block '{}' failed",
            path.display()
        ))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 按 `manifest.blocks` 顺序从 `root_dir/blocks/` 安全提取白名单状态文件（供拉回投影与历史兜底共用）。
pub(crate) fn extract_whitelisted_state_files_from_blocks(
    root_dir: &Path,
    manifest: &archive::ArchiveManifest,
    verify_hashes: bool,
    limits: ZipExtractLimits,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let blocks_dir = root_dir.join(REMOTE_BLOCKS_DIR);
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(root_dir, &blocks_dir)?;
    match fs::symlink_metadata(&blocks_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                || !meta.is_dir()
            {
                return Err(format!(
                    "[sync_target] security: blocks path '{}' is not a regular directory",
                    blocks_dir.display()
                ));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BTreeMap::new());
        }
        Err(err) => {
            return Err(format!(
                "[sync_target] inspect blocks dir '{}' failed: {err}",
                blocks_dir.display()
            ));
        }
    }
    let mut merged: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for block in &manifest.blocks {
        crate::agent_gate_policy::validate_safe_single_segment(&block.hash, "block hash")?;
        let block_path = blocks_dir.join(&block.hash);
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(root_dir, &block_path)?;
        let meta = fs::symlink_metadata(&block_path).ctx_fmt(format_args!(
            "[sync_target] missing block '{}' in snapshot",
            block.hash
        ))?;
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file()
        {
            return Err(format!(
                "[sync_target] security: block '{}' is not a regular file",
                block.hash
            ));
        }
        if verify_hashes {
            let actual_hash = stream_file_sha256_hex(&block_path)?;
            if actual_hash != block.hash {
                return Err(format!(
                    "[sync_target] security: block '{}' failed hash verification (actual={actual_hash})",
                    block.hash
                ));
            }
        }
        let extracted = extract_whitelisted_state_files_from_zip_file(&block_path, limits)?;
        for (file_name, bytes) in extracted {
            if let Some(prev) = merged.get(&file_name) {
                if prev != &bytes {
                    return Err(format!(
                        "[sync_target] security: conflicting projected state file '{file_name}' across blocks"
                    ));
                }
                continue;
            }
            merged.insert(file_name, bytes);
        }
    }
    Ok(merged)
}

/// 将已验证的白名单状态文件原子写入 `remote-*` 快照根目录（绝不碰工作区真源，严格守卫 INV-3）。
pub(crate) fn write_projected_state_files(
    project_path: &Path,
    snapshot_dir: &Path,
    states: &BTreeMap<String, Vec<u8>>,
) -> Result<usize, String> {
    for (file_name, bytes) in states {
        if !is_whitelisted_state_filename(file_name) {
            return Err(format!(
                "[sync_target] security: refusing to project non-whitelisted file '{file_name}'"
            ));
        }
        crate::agent_gate_policy::validate_safe_single_segment(file_name, "snapshot state file")?;
        let dest = snapshot_dir.join(file_name);
        assert_local_target_allowed(&dest)?;
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &dest)?;
        crate::commands::fs::write_atomic_physical_bytes(&dest, bytes).ctx_fmt(format_args!(
            "[sync_target] write projected snapshot state '{file_name}' failed"
        ))?;
    }
    Ok(states.len())
}

/// TimeMachine 历史 `remote-*` 快照透明解包兜底：当快照目录仅含 `manifest.json` + `blocks/`
/// 而无根目录投影状态文件时，以同一套安全防线从块 ZIP 中读取白名单状态文件到内存。
pub(crate) fn extract_state_files_from_remote_snapshot_dir(
    snap: &Path,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let manifest_path = snap.join(REMOTE_MANIFEST_FILE);
    let blocks_dir = snap.join(REMOTE_BLOCKS_DIR);
    let Ok(manifest_meta) = fs::symlink_metadata(&manifest_path) else {
        return Ok(BTreeMap::new());
    };
    let Ok(blocks_meta) = fs::symlink_metadata(&blocks_dir) else {
        return Ok(BTreeMap::new());
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&manifest_meta)
        || crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&blocks_meta)
    {
        return Err(
            "[sync_target] security: remote snapshot manifest or blocks directory is a symlink"
                .to_string(),
        );
    }
    if !manifest_meta.is_file() || !blocks_meta.is_dir() {
        return Ok(BTreeMap::new());
    }
    if manifest_meta.len() > MAX_REMOTE_MANIFEST_BYTES {
        return Err(format!(
            "[sync_target] security: remote snapshot manifest exceeds {} bytes",
            MAX_REMOTE_MANIFEST_BYTES
        ));
    }

    let manifest_file =
        fs::File::open(&manifest_path).ctx("[sync_target] open remote snapshot manifest failed")?;
    let mut manifest_bytes = Vec::new();
    std::io::Read::take(manifest_file, MAX_REMOTE_MANIFEST_BYTES.saturating_add(1))
        .read_to_end(&mut manifest_bytes)
        .ctx("[sync_target] read remote snapshot manifest failed")?;
    if manifest_bytes.len() as u64 > MAX_REMOTE_MANIFEST_BYTES {
        return Err(format!(
            "[sync_target] security: remote snapshot manifest exceeds {} bytes",
            MAX_REMOTE_MANIFEST_BYTES
        ));
    }
    let manifest: archive::ArchiveManifest = serde_json::from_slice(&manifest_bytes)
        .ctx("[sync_target] remote snapshot manifest parse failed")?;
    archive::validate_manifest(&manifest)?;
    extract_whitelisted_state_files_from_blocks(snap, &manifest, true, ZipExtractLimits::default())
}

/// 将历史 `remote-*` 快照安全解包出的白名单状态文件映射为 `(字节内容, 目标路径)`，
/// 与 `snapshot_timemachine::restore_targets` 保持一致的确定性恢复顺序。
pub(crate) fn map_remote_snapshot_restore_targets(
    root: &Path,
    extracted: &BTreeMap<String, Vec<u8>>,
) -> Vec<(Vec<u8>, PathBuf)> {
    let join_rel = |rel: &str| root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    let mut out: Vec<(Vec<u8>, PathBuf)> = Vec::new();
    let status_name = STATUS_FILE.rsplit('/').next().unwrap_or("status.json");
    if let Some(bytes) = extracted.get(status_name) {
        out.push((bytes.clone(), join_rel(STATUS_FILE)));
    }
    let projection_name = PROJECTION_STATUS_FILE
        .rsplit('/')
        .next()
        .unwrap_or("projection-status.json");
    if let Some(bytes) = extracted.get(projection_name) {
        out.push((bytes.clone(), join_rel(PROJECTION_STATUS_FILE)));
    }
    for (_, candidates) in WORLD_STATE_FILES.iter() {
        for name in candidates.iter() {
            if let Some(bytes) = extracted.get(*name) {
                out.push((bytes.clone(), join_rel(&format!(".novel/{name}"))));
            }
        }
    }
    out
}

/// 推送前安全校验导出产物路径：必须是普通非符号链接文件，且不位于受保护真源/数据区。
pub(crate) fn inspect_push_artifact(
    project_path: &Path,
    artifact_path: &Path,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(artifact_path).map_err(|_| {
        format!(
            "[sync_target] export artifact not found: {} (run an export first)",
            artifact_path.display()
        )
    })?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "[sync_target] export artifact must not be a symlink or reparse point: {}",
            artifact_path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "[sync_target] export artifact not found: {} (run an export first)",
            artifact_path.display()
        ));
    }
    if let Ok(rel) = artifact_path.strip_prefix(project_path) {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, artifact_path)?;
        let rel_posix = rel.to_string_lossy().replace('\\', "/");
        if crate::agent_gate::is_protected_target(&rel_posix) {
            return Err(format!(
                "[sync_target] export artifact must not reside in a protected truth surface: {}",
                artifact_path.display()
            ));
        }
    }
    assert_artifact_outside_protected_data_zone(artifact_path)
}

/// 递归安全拷贝目录内普通文件（自 `sync_target.rs` 抽离以守住单文件行数红线）。
pub(crate) fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    for entry in walkdir::WalkDir::new(from)
        .follow_links(false)
        .max_depth(LOCAL_WALK_MAX_DEPTH)
    {
        let entry = entry.ctx("[sync_target] walk failed")?;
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
            .ctx("[sync_target] strip_prefix failed")?;
        let destination = to.join(relative);
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(to, &destination)?;
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).ctx_fmt(format_args!(
                "[sync_target] create {} failed",
                parent.display()
            ))?;
        }
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(to, &destination)?;
        let bytes = fs::read(entry.path()).ctx_fmt(format_args!(
            "[sync_target] read {} failed",
            entry.path().display()
        ))?;
        crate::commands::fs::write_atomic_physical_bytes(&destination, &bytes).ctx_fmt(
            format_args!("[sync_target] copy {} failed", destination.display()),
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "sync_target_retry_tests.rs"]
mod tests;
