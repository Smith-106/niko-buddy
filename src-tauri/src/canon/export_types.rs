// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 导出/恢复/校验 IPC DTO 与备份 manifest 类型定义（从 `canon/export.rs` 拆分）。

#[cfg(test)]
use std::path::Path;

use serde::{Deserialize, Serialize};

/// `canon_export_project` 入参。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonExportRequest {
    /// 项目根目录（绝对路径）。
    pub project_path: String,
    /// 输出 zip 绝对路径。
    pub output_zip_path: String,
    /// 可选本地口令（AES-256）；None / 空 = 不加密。
    pub passphrase: Option<String>,
}

/// `canon_export_project` 出参。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonExportResult {
    pub success: bool,
    pub warnings: Vec<String>,
    /// 打包的数据文件数（不含 manifest）。
    pub file_count: u64,
    /// zip 容器字节数。
    pub total_size: u64,
    /// 容器 SHA-256 hex（小写）。
    pub checksum_sha256: Option<String>,
    /// 旁挂校验和文件路径（`<zip>.sha256`）。
    pub sidecar_path: Option<String>,
    pub error: Option<String>,
}

/// `canon_restore_project` 入参。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonRestoreRequest {
    /// 目标项目根目录（绝对路径；不存在则创建）。
    pub project_path: String,
    /// 备份 zip 绝对路径。
    pub zip_path: String,
    /// 期望的容器 SHA-256 hex（如 UI 让用户粘贴 sidecar 内容）；None 时自动找
    /// `<zip>.sha256` sidecar；默认 fail-closed 拒绝缺失校验和，除非显式传 `allow_unverified_container: true`。
    pub expected_checksum: Option<String>,
    /// 导出时的口令（若有）。
    pub passphrase: Option<String>,
    /// 是否显式允许在缺少 `.sha256` sidecar 且未传 `expected_checksum` 时仅凭内容摘要恢复（默认 false，fail-closed）。
    #[serde(default)]
    pub allow_unverified_container: bool,
}

/// 备份包内各组件文件计数（契约 4：camelCase 序列化，`canonLancedb` 小写 d 与既有字段一致）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonBackupComponentCounts {
    pub status: u64,
    pub drafts: u64,
    pub qm_drafts: u64,
    pub canon_lancedb: u64,
    pub wiki: u64,
    pub snapshots: u64,
    pub root_docs: u64,
}

/// `canon_restore_project` 出参。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonRestoreResult {
    pub success: bool,
    pub restored_status: bool,
    pub restored_drafts: bool,
    pub restored_canon_lancedb: bool,
    /// 实际替换的数据文件数。
    pub restored_files: u64,
    /// 容器层校验和是否比对成功（None = 无期望值且无 sidecar，降级）。
    pub checksum_verified: Option<bool>,
    /// 替换前自动备份的 zip 路径（supersede 保护）。
    pub auto_backup_path: Option<String>,
    pub warnings: Vec<String>,
    pub error: Option<String>,
    /// v2 新增：恢复包的 manifest 格式版本（校验失败时为 0）。
    #[serde(default)]
    pub format_version: u32,
    /// v2 新增：是否恢复了知识库/正文目录（QM/ 或 wiki/）。
    #[serde(default)]
    pub restored_wiki: bool,
    /// v2 新增：是否恢复了时光机快照目录（.novel/snapshots/）。
    #[serde(default)]
    pub restored_snapshots: bool,
    /// v2 新增：是否恢复了章节草稿箱（.qm-drafts/）。
    #[serde(default)]
    pub restored_qm_drafts: bool,
    /// v2 新增：是否恢复了顶层白名单书魂文档（soul.md/schema.md/purpose.md）。
    #[serde(default)]
    pub restored_root_docs: bool,
}

/// `canon_verify_export` 入参。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonVerifyRequest {
    pub zip_path: String,
    pub expected_checksum: Option<String>,
    pub passphrase: Option<String>,
}

/// `canon_verify_export` 出参。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonVerifyResult {
    pub success: bool,
    /// 容器校验和比对结果（None = 无期望值且无 sidecar 可比）。
    pub container_checksum_matches: Option<bool>,
    /// 实际计算的容器 SHA-256 hex。
    pub computed_checksum: Option<String>,
    pub manifest_found: bool,
    /// manifest 记录的数据文件数。
    pub file_count: u64,
    /// 内容层摘要是否与磁盘解压结果一致。
    pub content_digest_verified: bool,
    pub warnings: Vec<String>,
    pub error: Option<String>,
    /// v2 新增：manifest 格式版本（校验失败/缺 manifest 时为 0）。
    #[serde(default)]
    pub format_version: u32,
    /// v2 新增：各组件文件计数。
    #[serde(default)]
    pub component_counts: CanonBackupComponentCounts,
    /// v2 新增：备份创建时间（manifest.created_at）。
    #[serde(default)]
    pub created_at: Option<String>,
    /// v2 新增：备份项目名称（manifest.project_name）。
    #[serde(default)]
    pub project_name: Option<String>,
}

/// `canon_auto_backup` 入参。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonAutoBackupRequest {
    pub project_path: String,
    /// 备份原因标签（进文件名，如 "pre-supersede" / "pre-migration"）。
    pub reason: String,
    /// 是否包含已归档草稿（`.qm-drafts/archived/`）、已终结扁平草稿（`.qm-drafts/*.md` 中
    /// frontmatter `status` 为 `failed` / `saved` / `archived`）与可重建缓存；自动备份与恢复前备份默认 `false`。
    #[serde(default)]
    pub include_drafts: Option<bool>,
}

/// `canon_auto_backup` 出参。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonAutoBackupResult {
    pub success: bool,
    pub backup_path: Option<String>,
    pub checksum_sha256: Option<String>,
    pub warnings: Vec<String>,
    pub error: Option<String>,
}

// ──────────────────────────────────────────────────────────────────────────
// manifest（zip 内自描述）
// ──────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct ProjectBackupManifest {
    pub(super) kind: String,
    pub(super) format_version: u32,
    pub(super) created_at: String,
    pub(super) app_version: String,
    pub(super) project_name: String,
    pub(super) components: ManifestComponents,
    /// 数据文件数（不含 manifest 自身）。
    pub(super) file_count: u64,
    pub(super) content_sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(super) struct ManifestComponents {
    #[serde(default)]
    pub(super) status: bool,
    #[serde(default)]
    pub(super) drafts: bool,
    #[serde(default)]
    pub(super) canon_lancedb: bool,
    #[serde(default)]
    pub(super) wiki: bool,
    #[serde(default)]
    pub(super) snapshots: bool,
    #[serde(default)]
    pub(super) qm_drafts: bool,
    #[serde(default)]
    pub(super) root_docs: bool,
}

// ──────────────────────────────────────────────────────────────────────────
// TASK-004 薄适配：向块寻址原语（canon::archive）暴露单项目根
// ──────────────────────────────────────────────────────────────────────────

/// 薄适配（TASK-004）：把单项目根映射到 [`crate::canon::archive`] 的块寻址原语。
#[cfg(test)]
pub fn archive_manifest_for_project(
    project_path: &Path,
) -> Result<crate::canon::archive::ArchiveManifest, String> {
    crate::canon::archive::build_manifest(project_path)
}
