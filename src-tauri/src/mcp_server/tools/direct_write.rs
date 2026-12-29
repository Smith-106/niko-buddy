// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 外部写入审计落盘助手（供 `settings.set` 等受控写口复用）。
//!
//! Phase 3 已物理移除绕过 Draft-first 的 `chapter.write_direct`、`memory.write` 与 `undo_last`。

use std::path::{Path, PathBuf};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::registry::ToolError;

/// 正式提交与受控外部写入的审计记录（append-only JSONL 的一行）。
#[derive(Debug, serde::Serialize)]
pub(super) struct DirectWriteAudit<'a> {
    pub(super) ts: String,
    pub(super) source: &'a str,
    pub(super) tool: &'a str,
    pub(super) kind: &'a str,
    pub(super) path: &'a str,
    pub(super) before_hash: String,
    pub(super) after_hash: String,
    /// 回滚所需的快照 id；`null` 表示该目标不需要快照。
    pub(super) snapshot_ref: Option<String>,
}

/// 打开审计文件（fail-closed：拿不到审计落点就不许写）。
pub(super) fn open_audit_log(project: &Path) -> Result<(std::fs::File, PathBuf), ToolError> {
    let audit_path =
        crate::mcp_server::writes::external_audit_path(project).map_err(ToolError::internal)?;
    let audit_dir = audit_path
        .parent()
        .ok_or_msg("审计路径没有父目录")
        .map_err(ToolError::internal)?;
    if let Err(e) = std::fs::create_dir_all(audit_dir) {
        return Err(ToolError::internal(format!(
            "无法创建审计目录 {}: {e}；为安全起见本次写入未执行",
            audit_dir.display()
        )));
    }
    let file = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&audit_path)
    {
        Ok(f) => f,
        Err(e) => {
            return Err(ToolError::internal(format!(
                "审计文件不可写 {}: {e}；为安全起见本次写入未执行",
                audit_path.display()
            )));
        }
    };
    Ok((file, audit_path))
}

pub(super) fn sync_audit_line(
    file: &mut std::fs::File,
    record: &impl serde::Serialize,
) -> Result<(), String> {
    use std::io::Write;
    let mut line = serde_json::to_string(record).ctx("审计记录序列化失败")?;
    line.push('\n');
    file.write_all(line.as_bytes()).ctx("审计落盘失败")?;
    file.sync_data().ctx("审计落盘失败")
}

pub(super) fn append_audit_line(
    file: &mut std::fs::File,
    record: &DirectWriteAudit<'_>,
) -> Result<(), String> {
    sync_audit_line(file, record)
}
