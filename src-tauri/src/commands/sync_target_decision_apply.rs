// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! sync-target 逐项裁决落地执行与相对路径守卫——自 `sync_target_decision.rs` 剥离（M9 收敛拆分）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::sync_target::conflict_file_name;
use super::sync_target_decision::{
    append_item_journal, base_available_for, batch_id_of, snapshot_dir, try_read_journal,
    PickChoice, SyncItemRecord, ITEM_STATUS_APPLIED, ITEM_STATUS_ERROR, ITEM_STATUS_KEEP_BOTH,
};
use super::sync_target_decision_config::assert_local_target_allowed;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

// ── 逐项裁决落盘 ────────────────────────────────────────────────────────────

/// 逐项裁决请求（一次调用可带多项：单项失败不影响其他项）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncItemDecisionRequest {
    pub path: String,
    pub decision: String,
}

/// 逐项裁决结果（每项独立成功/失败，失败项可原样重试）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncItemDecisionResult {
    pub path: String,
    pub decision: String,
    /// `applied` | `keep_both` | `error`。
    pub status: String,
    /// 落盘位置（相对项目根；`keep_both` 无落盘动作 → None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 相对路径守卫：不得绝对、不得含 `..`、控制字符、`:`、反斜杠、空段、尾点/尾空格或 Windows 保留名。
pub fn assert_safe_relative_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("[sync_target] item path must not be empty".to_string());
    }
    if path.starts_with('/')
        || path.contains('\\')
        || path.contains(':')
        || path.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "[sync_target] item path must be a relative POSIX path: {path}"
        ));
    }
    for segment in path.split('/') {
        crate::agent_gate_policy::validate_safe_single_segment(segment, "item path segment")
            .ctx_fmt(format_args!("[sync_target] malformed item path '{path}'"))?;
    }
    Ok(())
}

/// 批次键 → 可安全落盘的目录名（只留 ASCII 字母数字与 `-` `_`）。
pub(super) fn sanitize_batch_token(value: &str) -> String {
    let token: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if token.is_empty() {
        "batch".to_string()
    } else {
        token
    }
}

fn probe_optional_conflict_dir(path: &Path) -> Result<Option<PathBuf>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "[sync_target] conflict directory must not be a symlink or reparse point: {}",
                    path.display()
                ));
            }
            if meta.is_dir() {
                Ok(Some(path.to_path_buf()))
            } else {
                Err(format!(
                    "[sync_target] expected conflict directory but found non-directory: {}",
                    path.display()
                ))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "[sync_target] inspect conflict directory '{}' failed: {e}",
            path.display()
        )),
    }
}

/// 逐项裁决落盘（**每项独立**）+ 回写逐项 journal（decision / actor / 时间 / 状态）。
///
/// 规则（不可放松）：
/// 1. `actor` 为空 → 整次调用拒绝（逐项选择必须是显式用户动作，禁止静默自动裁决）。
/// 2. 无 base → 只接受 `keep_both`；`pick_mine` / `pick_theirs` 记 `error`。
///    「无 base」的判据与展示侧同源：`base_rev` + `base_content_hash` 成对 **且**
///    `.novel/snapshots/remote-<id>-rev-<base>` 目录存在（`base_available_for`）。
///    只看指针不看目录时，纯 push 工作流（从不生成 base 快照）会出现「UI 不可选、
///    直接 IPC 却写得进去」的两套标准。
/// 3. 缺任一侧目录 → 同样只接受 `keep_both`（缺侧时无法判定「谁改了什么」）。
/// 4. 落盘目标恒为 `.novel/resolutions/<batch>/<path>`，并经写入权威判定
///    （`SyncPull` 来源只接受 `Allow`）；**永不覆盖工作文件树**。
/// 5. 任一项失败只标该项 `error`，其余项继续（不整体回滚）。
#[allow(clippy::too_many_arguments)]
pub fn apply_item_decisions_impl(
    project_path: &Path,
    manifest_id: &str,
    revision: u64,
    direction: &str,
    ts: &str,
    device_id: &str,
    actor: &str,
    requests: &[SyncItemDecisionRequest],
    decided_at: &str,
) -> Result<Vec<SyncItemDecisionResult>, String> {
    crate::agent_gate_policy::validate_safe_single_segment(manifest_id, "manifest_id")?;
    let actor = actor.trim();
    if actor.is_empty() {
        return Err(
            "[sync_target] per-item decision requires an explicit actor (no silent auto-pick)"
                .to_string(),
        );
    }
    if requests.is_empty() {
        return Err("[sync_target] no per-item decisions supplied".to_string());
    }
    // DEF-W2-057：落盘与写 journal 前严格校验所有 decision 合法枚举值，拒绝非法值且绝不改写为 keep_both。
    let parsed_decisions: Vec<PickChoice> = requests
        .iter()
        .map(|req| {
            PickChoice::parse_strict(&req.decision).map_err(|e| {
                format!(
                    "[sync_target] invalid per-item decision '{}' for '{}': {e}",
                    req.decision, req.path
                )
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let batch_id = batch_id_of(manifest_id, ts, direction);
    // 批次查找也必须带方向：同一 ts 下 push / pull 是两条不同批次，不能靠 `.rev()`
    // 取“最后一条”了事（旧实现会把 push 批次的 base 语义静默换成 pull 的）。
    let stored = try_read_journal(project_path)?
        .into_iter()
        .rev()
        .find(|entry| {
            entry.manifest_id == manifest_id && entry.ts == ts && entry.direction == direction
        });
    // 写入门禁与展示判据同源（指针成对 + base 快照目录存在）。
    let base_available = stored
        .as_ref()
        .map(|entry| base_available_for(project_path, entry))
        .unwrap_or(false);
    let mine_root = snapshot_dir(project_path, manifest_id, revision);
    let theirs_root = match conflict_file_name(device_id, ts) {
        Ok(name) => probe_optional_conflict_dir(&project_path.join(".novel").join(name))?,
        Err(_) => None,
    };

    let mut results: Vec<SyncItemDecisionResult> = Vec::with_capacity(requests.len());
    for (request, choice) in requests.iter().zip(parsed_decisions) {
        let started = std::time::Instant::now();
        let recorded_decision = choice.as_str().to_string();
        let outcome = apply_single_item(
            project_path,
            &batch_id,
            base_available,
            mine_root.as_deref(),
            theirs_root.as_deref(),
            request,
            Ok(choice),
        );
        let (status, output_path, error) = match outcome {
            Ok(landed) => landed,
            Err(message) => (ITEM_STATUS_ERROR.to_string(), None, Some(message)),
        };
        let record = SyncItemRecord {
            batch_id: batch_id.clone(),
            manifest_id: manifest_id.to_string(),
            revision,
            direction: direction.to_string(),
            ts: ts.to_string(),
            device_id: device_id.to_string(),
            path: request.path.clone(),
            status: status.clone(),
            duration_ms: started.elapsed().as_millis() as u64,
            error: error.clone(),
            decision: Some(recorded_decision.clone()),
            actor: Some(actor.to_string()),
            decided_at: Some(decided_at.to_string()),
        };
        append_item_journal(project_path, &record)?;
        results.push(SyncItemDecisionResult {
            path: request.path.clone(),
            decision: recorded_decision,
            status,
            output_path,
            error,
        });
    }
    Ok(results)
}

/// 单项落盘（内部；错误即该项失败，调用方负责记账与继续）。
pub(super) fn apply_single_item(
    project_path: &Path,
    batch_id: &str,
    base_available: bool,
    mine_root: Option<&Path>,
    theirs_root: Option<&Path>,
    request: &SyncItemDecisionRequest,
    decision: Result<PickChoice, String>,
) -> Result<(String, Option<String>, Option<String>), String> {
    let choice = decision?;
    assert_safe_relative_path(&request.path)?;
    if !choice.allowed_without_base() && !base_available {
        return Err(
            "[sync_target] this batch has no base pointer: only keep_both is allowed (old batches are never rewritten)"
                .to_string(),
        );
    }
    let source_root = match choice {
        // 保留两者：两侧本已各自保留，无落盘动作。
        PickChoice::KeepBoth => return Ok((ITEM_STATUS_KEEP_BOTH.to_string(), None, None)),
        PickChoice::PickMine => mine_root
            .ok_or_msg("[sync_target] local (mine) side is not available for this batch")?,
        PickChoice::PickTheirs => theirs_root
            .ok_or_msg("[sync_target] remote (theirs) side is not available for this batch")?,
    };
    let source = source_root.join(&request.path);
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &source)?;
    let source_meta = fs::symlink_metadata(&source).ctx_fmt(format_args!(
        "[sync_target] read {} failed",
        source.display()
    ))?;
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&source_meta)
        || !source_meta.is_file()
    {
        return Err(format!(
            "[sync_target] source is not a regular file: {}",
            source.display()
        ));
    }
    let bytes = fs::read(&source).ctx_fmt(format_args!(
        "[sync_target] read {} failed",
        source.display()
    ))?;
    let destination = project_path
        .join(".novel/resolutions")
        .join(sanitize_batch_token(batch_id))
        .join(&request.path);
    assert_local_target_allowed(&destination)?;
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &destination)?;
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).ctx_fmt(format_args!(
            "[sync_target] create {} failed",
            parent.display()
        ))?;
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_path, &destination)?;
    crate::commands::fs::write_atomic_physical_bytes(&destination, &bytes).ctx_fmt(
        format_args!("[sync_target] write {} failed", destination.display()),
    )?;
    let relative = destination
        .strip_prefix(project_path)
        .unwrap_or(destination.as_path())
        .to_string_lossy()
        .replace('\\', "/");
    Ok((ITEM_STATUS_APPLIED.to_string(), Some(relative), None))
}

#[cfg(test)]
mod def_w2_057_tests {
    use super::*;
    use crate::commands::sync_target_decision::{try_read_item_journal, PICK_KEEP_BOTH};

    fn new_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-def-w2-057-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn def_w2_057_rejects_invalid_decision_without_writing_keep_both_to_journal() {
        let root = new_temp_dir("invalid-decision");
        let err = apply_item_decisions_impl(
            &root,
            "demo",
            2,
            "conflict",
            "20261210120000",
            "device-b",
            "niko",
            &[SyncItemDecisionRequest {
                path: "a.md".to_string(),
                decision: "overwrite_all".to_string(),
            }],
            "2026-12-10T12:00:01Z",
        )
        .expect_err("invalid decision enum must fail closed");
        assert!(err.contains("invalid per-item decision"), "{err}");
        assert!(
            try_read_item_journal(&root)
                .expect("read item journal")
                .is_empty(),
            "rejected invalid decision must never persist keep_both into sync-item-journal.jsonl"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn def_w2_057_conflict_dir_probe_propagates_non_not_found_error() {
        let root = new_temp_dir("conflict-dir-err");
        fs::create_dir_all(root.join(".novel")).expect("create .novel");
        let conflict_name = conflict_file_name("device-b", "20261210120000").expect("name");
        // 将冲突目录路径占为普通文件，模拟非 NotFound 的异常冲突目录状态
        fs::write(root.join(".novel").join(&conflict_name), b"not-a-dir").expect("write");

        let err = apply_item_decisions_impl(
            &root,
            "demo",
            2,
            "conflict",
            "20261210120000",
            "device-b",
            "niko",
            &[SyncItemDecisionRequest {
                path: "a.md".to_string(),
                decision: PICK_KEEP_BOTH.to_string(),
            }],
            "2026-12-10T12:00:01Z",
        )
        .expect_err("non-directory conflict path must fail closed instead of mapping to None");
        assert!(err.contains("conflict directory"), "{err}");
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
#[path = "sync_target_decision_apply_w3b_tests.rs"]
mod w3b_tests;
