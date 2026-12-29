// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 外部写入审计落盘助手（供 `settings.set` 等受控写口复用）。
//!
//! Phase 3 已物理移除绕过 Draft-first 的 `chapter.write_direct`、`memory.write` 与 `undo_last`。

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::registry::ToolError;

/// 进程级审计日志写入互斥锁：串行化 `external-writes.jsonl` 的打开与追加落盘，
/// 防止并发 `formal_commit` / `settings.set` / `mcp_control` 追加写交错截断 JSONL 行。
static AUDIT_LOG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_audit_log() -> MutexGuard<'static, ()> {
    AUDIT_LOG_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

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

fn open_audit_log_unlocked(project: &Path) -> Result<(std::fs::File, PathBuf), ToolError> {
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

fn sync_audit_line_unlocked(
    file: &mut std::fs::File,
    record: &impl serde::Serialize,
) -> Result<(), String> {
    use std::io::Write;
    let mut line = serde_json::to_string(record).ctx("审计记录序列化失败")?;
    line.push('\n');
    file.write_all(line.as_bytes()).ctx("审计落盘失败")?;
    file.sync_data().ctx("审计落盘失败")
}

/// 打开审计文件（fail-closed：拿不到审计落点就不许写，由进程级审计写锁串行化）。
pub(super) fn open_audit_log(project: &Path) -> Result<(std::fs::File, PathBuf), ToolError> {
    let _guard = lock_audit_log();
    open_audit_log_unlocked(project)
}

/// 在进程级审计写锁保护下追加单行 JSONL 并 `sync_data`。
pub(super) fn sync_audit_line(
    file: &mut std::fs::File,
    record: &impl serde::Serialize,
) -> Result<(), String> {
    let _guard = lock_audit_log();
    sync_audit_line_unlocked(file, record)
}

/// 在单次互斥锁持有期内原子完成打开审计日志 + 追加 JSONL + `sync_data`。
pub(super) fn open_and_append_audit_line(
    project: &Path,
    record: &DirectWriteAudit<'_>,
    tool_label: &str,
) -> Result<PathBuf, ToolError> {
    let _guard = lock_audit_log();
    let (mut file, audit_path) = open_audit_log_unlocked(project)?;
    sync_audit_line_unlocked(&mut file, record)
        .map_err(|e| ToolError::internal(format!("{tool_label}: 审计落盘失败，中止操作: {e}")))?;
    Ok(audit_path)
}

#[cfg(test)]
pub(super) fn append_audit_line(
    file: &mut std::fs::File,
    record: &DirectWriteAudit<'_>,
) -> Result<(), String> {
    sync_audit_line(file, record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    #[test]
    fn issue193_concurrent_audit_appends_produce_intact_jsonl_lines() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let project = tmp.path().to_path_buf();
        let threads = 8usize;
        let writes_per_thread = 16usize;
        let barrier = Arc::new(Barrier::new(threads));
        let mut handles = Vec::with_capacity(threads);

        for tid in 0..threads {
            let proj = project.clone();
            let bar = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                bar.wait();
                for seq in 0..writes_per_thread {
                    let use_atomic_helper = (seq & 1) == 0;
                    let target = format!("chapter:{tid}:seq:{seq}");
                    let before = format!("before-{tid}-{seq}");
                    let after = format!("after-{tid}-{seq}-{}", "x".repeat(120));
                    let record = DirectWriteAudit {
                        ts: chrono::Utc::now().to_rfc3339(),
                        source: "external_agent",
                        tool: if use_atomic_helper {
                            "draft.accept"
                        } else {
                            "settings.set"
                        },
                        kind: "concurrent_test",
                        path: &target,
                        before_hash: before,
                        after_hash: after,
                        snapshot_ref: None,
                    };
                    if use_atomic_helper {
                        open_and_append_audit_line(&proj, &record, "draft.accept")
                            .expect("open_and_append_audit_line ok");
                    } else {
                        let (mut file, _) = open_audit_log(&proj).expect("open_audit_log ok");
                        append_audit_line(&mut file, &record).expect("append_audit_line ok");
                    }
                }
            }));
        }

        for h in handles {
            h.join().expect("thread panicked");
        }

        let audit_path =
            crate::mcp_server::writes::external_audit_path(&project).expect("external_audit_path");
        let raw = std::fs::read_to_string(&audit_path).expect("read audit log");
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), threads * writes_per_thread);

        let mut seen = std::collections::HashSet::new();
        for line in lines {
            let parsed: serde_json::Value =
                serde_json::from_str(line).expect("each audit line must be valid intact JSON");
            assert_eq!(parsed["kind"], "concurrent_test");
            let path = parsed["path"].as_str().expect("path string");
            assert!(seen.insert(path.to_string()), "duplicate entry: {path}");
        }
        assert_eq!(seen.len(), threads * writes_per_thread);
    }
}
