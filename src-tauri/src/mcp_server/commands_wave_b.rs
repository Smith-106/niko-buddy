// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Wave B 新增 Tauri IPC 命令（全量接入 `panic_guard` 首行守卫）。
//!
//! 1. `mcp_server_write_project_antigravity_config` —— 项目级隔离配置 `<book_root>/.agents/plugins/nb-local/mcp_config.json` 与 `.gitignore` 自动维护
//! 2. `mcp_server_get_autostart_config` —— 查询 UI 显式 opt-in 自启配置（仅限 `read`/`project`）
//! 3. `mcp_server_set_autostart_config` —— 写入 UI 显式 opt-in 自启配置（fail-closed 拒绝对 `full`/`auto`/`settings` 持久化）
//! 4. `mcp_server_get_auth_diagnostics` —— 查询最近 20 条脱敏 401/403/429 拒登诊断记录
//! 5. `mcp_server_clear_auth_backoff` —— 一键清空鉴权失败退避桶与诊断历史
//! 6. `mcp_record_formal_commit_guard` —— 双门控验证自动采纳前置守卫：同时落单文件快照、时光机目录快照与不可关闭审计日志

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Manager;

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::auth_diagnostics::{McpAuthDiagnosticsSnapshot, McpClearBackoffResult};
use super::autostart_prefs::{read_autostart_prefs, write_autostart_prefs, McpAutostartConfigDto};
use super::project_mcp_config::{
    write_project_antigravity_mcp_config, ProjectAntigravityMcpConfigWriteResult,
};
use super::tools::formal_commit::append_formal_commit_audit;
use super::{auth, session, writes, McpServerHandle};

/// 正式提交守卫落盘结果。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FormalCommitGuardResult {
    pub file_snapshot_id: Option<String>,
    pub timeline_snapshot_id: String,
    pub copied_state_files: Vec<String>,
    pub audit_recorded: bool,
}

fn create_timemachine_dir_snapshot(
    project_root: &Path,
    chapter_number: u32,
    reason: &str,
    expected_sha256: &str,
) -> Result<(String, Vec<String>), String> {
    let snap_root = project_root.join(".novel").join("snapshots");
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &snap_root)?;
    std::fs::create_dir_all(&snap_root).ctx("failed to create .novel/snapshots directory")?;

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let rand_suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    // 使用纯数字章节号片段便于 `snapshot_timemachine::chapter_span_from_id` 准确识别章节号。
    let snap_id = format!("mcp-commit-ch{chapter_number:03}-{now_ms}-{rand_suffix}");
    let snap_dir = snap_root.join(&snap_id);
    std::fs::create_dir_all(&snap_dir).ctx("failed to create timeline snapshot dir")?;

    let novel_dir = project_root.join(".novel");
    let mut candidate_files: Vec<&str> = vec!["status.json", "projection-status.json"];
    for (_, names) in crate::snapshot_timemachine::WORLD_STATE_FILES.iter() {
        for name in names.iter() {
            if !candidate_files.contains(name) {
                candidate_files.push(name);
            }
        }
    }

    let mut copied = Vec::new();
    for file_name in candidate_files {
        let src = novel_dir.join(file_name);
        let Ok(meta) = std::fs::symlink_metadata(&src) else {
            continue;
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file()
        {
            continue;
        }
        let bytes = std::fs::read(&src).ctx_quoted_path("failed to read state file", &src)?;
        let dst = snap_dir.join(file_name);
        crate::commands::fs::write_atomic_physical_bytes(&dst, &bytes)
            .ctx_quoted_path("failed to write snapshot state file", &dst)?;
        copied.push(file_name.to_string());
    }

    let note_content = format!(
        "id={snap_id}\nchapter={chapter_number}\nreason={reason}\nexpected_sha256={expected_sha256}\ncopied_files={}\ncreated_at={}\n",
        copied.join(","),
        chrono::Utc::now().to_rfc3339(),
    );
    crate::commands::fs::write_atomic_physical_bytes(
        &snap_dir.join("snapshot-note.txt"),
        note_content.as_bytes(),
    )
    .ctx("failed to persist timeline snapshot note")?;

    Ok((snap_id, copied))
}

fn record_formal_commit_guard_sync(
    project_path: &str,
    chapter_number: u32,
    target_rel_path: Option<&str>,
    tool: &str,
    reason: &str,
    expected_sha256: &str,
) -> Result<FormalCommitGuardResult, String> {
    let project_root = writes::canonical_project(Path::new(project_path))?;

    // 1. 可选单文件字节级快照（用于逐字节回滚）
    let file_snapshot_id = match target_rel_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(rel) => {
            let target = writes::resolve_external_truth_target(&project_root, Path::new(rel))?;
            let snap = writes::create_snapshot(&project_root, &target)?;
            Some(snap.id)
        }
        None => None,
    };

    // 2. 时光机目录快照（可被 SnapshotTimeline 枚举、预览与原子恢复）
    let (timeline_snapshot_id, copied_state_files) =
        create_timemachine_dir_snapshot(&project_root, chapter_number, reason, expected_sha256)?;

    // 3. 不可关闭 append-only 审计行（fail-closed：写失败必须返回 Err 阻止自动采纳）
    let tool_label = if tool == "verified_auto_accept" {
        "verified_auto_accept"
    } else if tool == "batch_accept_ready" {
        "batch_accept_ready"
    } else {
        "draft.accept"
    };
    let target_label = format!("chapter:{chapter_number}:snap:{timeline_snapshot_id}");
    append_formal_commit_audit(
        &project_root.to_string_lossy(),
        tool_label,
        "formal_commit_guard",
        &target_label,
        expected_sha256,
        &timeline_snapshot_id,
    )
    .map_err(|e| e.message)?;

    Ok(FormalCommitGuardResult {
        file_snapshot_id,
        timeline_snapshot_id,
        copied_state_files,
        audit_recorded: true,
    })
}

/// 写入项目级隔离配置 `<project_path>/.agents/plugins/nb-local/mcp_config.json` 并自动维护 `.gitignore`。
#[tauri::command]
pub async fn mcp_server_write_project_antigravity_config<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    handle: tauri::State<'_, McpServerHandle>,
    project_path: String,
    profile: Option<String>,
    dual_profile: Option<bool>,
    compact: Option<bool>,
) -> Result<ProjectAntigravityMcpConfigWriteResult, String> {
    crate::panic_guard::run_guarded_async(
        "mcp_server_write_project_antigravity_config",
        async move {
            crate::app_lock::require_unlocked_async().await?;
            crate::fs_scope::assert_path(
                &PathBuf::from(&project_path),
                crate::fs_scope::Access::Write,
            )?;
            let parsed_profile = match profile.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => session::ToolProfile::WriterSub,
                Some(raw) => session::ToolProfile::parse(raw)
                    .ok_or_fmt(format_args!("Unknown MCP tool profile: {raw}"))?,
            };
            let write_dual = dual_profile.unwrap_or(true);
            let use_compact = compact.unwrap_or(true);
            let app_data_dir = app
                .path()
                .app_data_dir()
                .ctx("failed to resolve app data directory")?;
            let _lifecycle = handle.lifecycle.lock().await;
            let port = handle.port().unwrap_or_else(|| handle.configured_port());
            crate::panic_guard::run_guarded_blocking(
                "mcp_server_write_project_antigravity_config",
                move || {
                    let (tokens, _migrated) = auth::ensure_profile_tokens()?;
                    write_project_antigravity_mcp_config(
                        &app_data_dir,
                        &project_path,
                        port,
                        parsed_profile,
                        write_dual,
                        use_compact,
                        &tokens,
                    )
                },
            )
            .await
        },
    )
    .await
}

/// 读取 UI 显式 opt-in 启动时自动恢复本地 MCP 偏好（fail-closed：仅允许 `read`/`project`）。
#[tauri::command]
pub async fn mcp_server_get_autostart_config<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<McpAutostartConfigDto, String> {
    crate::panic_guard::run_guarded_async("mcp_server_get_autostart_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ctx("failed to resolve app data directory")?;
        crate::panic_guard::run_guarded_blocking("mcp_server_get_autostart_config", move || {
            Ok(read_autostart_prefs(&app_data_dir))
        })
        .await
    })
    .await
}

/// 持久化 UI 显式 opt-in 启动时自动恢复本地 MCP 偏好（严禁 `full`/`auto`/`settings`）。
#[tauri::command]
pub async fn mcp_server_set_autostart_config<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    enabled: bool,
    scope: String,
) -> Result<McpAutostartConfigDto, String> {
    crate::panic_guard::run_guarded_async("mcp_server_set_autostart_config", async move {
        crate::app_lock::require_unlocked_async().await?;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ctx("failed to resolve app data directory")?;
        crate::panic_guard::run_guarded_blocking("mcp_server_set_autostart_config", move || {
            write_autostart_prefs(&app_data_dir, enabled, &scope)
        })
        .await
    })
    .await
}

/// 查询最近 20 条脱敏 401/403/429 拒登/异常请求诊断记录与当前活跃退避桶统计。
#[tauri::command]
pub async fn mcp_server_get_auth_diagnostics(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpAuthDiagnosticsSnapshot, String> {
    crate::panic_guard::run_guarded_async("mcp_server_get_auth_diagnostics", async move {
        crate::app_lock::require_unlocked_async().await?;
        Ok(handle.auth_diagnostics())
    })
    .await
}

/// 一键清空所有鉴权失败退避桶与诊断记录。
#[tauri::command]
pub async fn mcp_server_clear_auth_backoff(
    handle: tauri::State<'_, McpServerHandle>,
) -> Result<McpClearBackoffResult, String> {
    crate::panic_guard::run_guarded_async("mcp_server_clear_auth_backoff", async move {
        crate::app_lock::require_unlocked_async().await?;
        Ok(handle.clear_auth_backoffs())
    })
    .await
}

/// 正式自动/批量采纳前置守卫：写单文件快照 + 时光机目录快照 + 不可关闭审计记录（任一步失败 fail-closed）。
#[tauri::command]
pub async fn mcp_record_formal_commit_guard(
    project_path: String,
    chapter_number: u32,
    target_rel_path: Option<String>,
    tool: Option<String>,
    reason: Option<String>,
    expected_sha256: Option<String>,
) -> Result<FormalCommitGuardResult, String> {
    crate::panic_guard::run_guarded_async("mcp_record_formal_commit_guard", async move {
        crate::app_lock::require_unlocked_async().await?;
        let root = PathBuf::from(&project_path);
        crate::fs_scope::assert_path(&root, crate::fs_scope::Access::Write)?;
        let tool_name = tool.unwrap_or_else(|| "draft.accept".to_string());
        let note = reason.unwrap_or_else(|| "formal commit guard".to_string());
        let sha = expected_sha256.unwrap_or_default();
        crate::panic_guard::run_guarded_blocking("mcp_record_formal_commit_guard", move || {
            record_formal_commit_guard_sync(
                &project_path,
                chapter_number,
                target_rel_path.as_deref(),
                &tool_name,
                &note,
                &sha,
            )
        })
        .await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formal_commit_guard_writes_timemachine_dir_snapshot_and_audit() {
        let project = std::env::temp_dir().join(format!(
            "niko-buddy-formal-guard-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let novel_dir = project.join(".novel");
        let ch_dir = project.join("QM").join("chapters");
        std::fs::create_dir_all(&novel_dir).expect("create .novel");
        std::fs::create_dir_all(&ch_dir).expect("create QM/chapters");
        std::fs::write(novel_dir.join("status.json"), r#"{"chapter":5}"#).expect("seed status");
        std::fs::write(
            novel_dir.join("projection-status.json"),
            r#"{"synced":true}"#,
        )
        .expect("seed projection");
        std::fs::write(ch_dir.join("ch005.md"), "before content").expect("seed chapter");

        let res = record_formal_commit_guard_sync(
            &project.to_string_lossy(),
            5,
            Some("QM/chapters/ch005.md"),
            "verified_auto_accept",
            "dual-gate pass",
            "deadbeef",
        )
        .expect("record formal commit guard");

        assert!(res.audit_recorded);
        assert!(res.file_snapshot_id.is_some());
        assert!(res.timeline_snapshot_id.contains("ch005"));
        assert!(res.copied_state_files.contains(&"status.json".to_string()));
        assert!(res
            .copied_state_files
            .contains(&"projection-status.json".to_string()));

        // 验证时光机可原生枚举并生成恢复 challenge token
        let chain = crate::snapshot_timemachine::snapshot::snapshot_list_chain(&project, 0, 20);
        assert_eq!(chain.total, 1);
        assert_eq!(chain.points[0].id, res.timeline_snapshot_id);
        assert!(chain.points[0].chapter_span.is_some());

        let preview = crate::snapshot_timemachine::snapshot::snapshot_preview_point(
            &project,
            &res.timeline_snapshot_id,
        );
        assert!(preview.confirm_token.is_some());

        // 验证审计日志已落盘
        let audit_path = writes::external_audit_path(&project).expect("audit path");
        let audit_raw = std::fs::read_to_string(&audit_path).expect("read audit");
        assert!(audit_raw.contains("verified_auto_accept"));
        assert!(audit_raw.contains("formal_commit_guard"));

        let _ = std::fs::remove_dir_all(&project);
    }
}
