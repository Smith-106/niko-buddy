//! EPIC-001 / TASK-005 / ADR-29: Style exemplar 标记 command（Rust 侧）。
//!
//! UI 经 `mark_style_exemplar` Tauri command 在 Rust 侧直接读写
//! `.novel/style-exemplars.json`（read-modify-write + serde_json），与 TS 侧
//! `markStyleExemplar`（style-exemplars-loader.ts，供 contextPack 注入用）
//! 逻辑镜像 — 两端读写同一文件，HARD-1 真源是 `.novel/style-exemplars.json`
//! 文件本身。
//!
//! HARD-2 Draft-first 例外（C-001 决议，ADR-29）：exemplar 是用户主动标记
//! 非 AI 产出，直写正式层 `.novel/style-exemplars.json`，不经 pending→accept
//! 流程。UI 须明确标注「用户标记锚点」非自动生成。
//!
//! PAT-DC1（CWE-532 日志脱敏）：损坏 JSON 抛脱敏异常（`style exemplars file
//! is corrupt`），不暴露 raw JSON 内容或文件路径。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::err_ctx::ResultCtxExt;

/// exemplar 标记类型枚举（PAT-G2 镜像：与 TS VALID_MARK_TYPES 一致）。
const VALID_MARK_TYPES: &[&str] = &["style", "voice", "pacing", "thrill", "pull", "consistency"];

/// exemplar 标记输入负载（UI → Rust）。
///
/// `mark_type` 在 Rust 侧做枚举校验（镜像 TS `assertValidMarkType`），
/// 非法值返回 `Err`，防止 twin loader 漏检模式（PAT-G2）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkStyleExemplarInput {
    pub chapter_id: String,
    pub text: String,
    pub mark_type: String,
    pub note: Option<String>,
}

/// style exemplar 单条记录（Rust 侧镜像 TS `StyleExemplar`）。
///
/// `exemplar_id` 用 `uuid::Uuid::new_v4()` 生成（与 TS `crypto.randomUUID`
/// 等价的 v4 UUID）。`created_at` 用 ISO-8601 UTC 串（与 TS
/// `new Date().toISOString()` 一致）。
///
/// FIX-2/EC-1 双格式兼容：`id`/`marked_at` 为 v1.0 版式别名字段（serde alias），
/// 读取时自动映射到 `exemplar_id`/`created_at`；写入始终输出新格式字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleExemplarRecord {
    #[serde(alias = "id")]
    pub exemplar_id: String,
    pub chapter_id: String,
    pub text: String,
    pub mark_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(alias = "markedAt")]
    pub created_at: String,
}

/// v1.0 包装对象形状（FIX-2/EC-1）：`{$schema, exemplars: [...]}`。
#[derive(Debug, Deserialize)]
struct WrappedExemplars {
    exemplars: Vec<StyleExemplarRecord>,
}

/// 校验 markType 枚举值。非法值返回脱敏 `Err`（PAT-G2 镜像）。
fn validate_mark_type(mark_type: &str) -> Result<(), String> {
    if VALID_MARK_TYPES.contains(&mark_type) {
        Ok(())
    } else {
        Err(format!("invalid markType: {}", mark_type))
    }
}

/// `.novel/style-exemplars.json` 文件路径（项目根 → 文件）。
fn exemplars_file_path(project_path: &str) -> String {
    let normalized = project_path.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    format!("{trimmed}/.novel/style-exemplars.json")
}

/// 校验并解析安全的 `.novel/style-exemplars.json` 物理路径（STD-W4-01）。
fn resolve_safe_exemplars_path(project_path: &str) -> Result<PathBuf, String> {
    if project_path.trim().is_empty() {
        return Err("empty path".to_string());
    }
    let raw = exemplars_file_path(project_path);
    let path = crate::commands::fs::resolve_project_storage_path(&raw)?;
    let p = Path::new(&path);
    crate::commands::fs::assert_safe_fs_path(p)?;
    Ok(p.to_path_buf())
}

/// 双格式兼容解析（FIX-2/EC-1，PAT-DC1：损坏 JSON 仅抛脱敏异常，不暴露 raw 内容或路径）。
fn parse_exemplars_json(raw: &str) -> Result<Vec<StyleExemplarRecord>, String> {
    if let Ok(arr) = serde_json::from_str::<Vec<StyleExemplarRecord>>(raw) {
        return Ok(arr);
    }
    if let Ok(wrapped) = serde_json::from_str::<WrappedExemplars>(raw) {
        return Ok(wrapped.exemplars);
    }
    Err("style exemplars file is corrupt".to_string())
}

/// 显式区分 `NotFound` 与其他 IO/解析错误，绝不吞掉读错误或覆盖损坏文件（STD-W4-02）。
fn read_exemplars_file(p: &Path) -> Result<Option<Vec<StyleExemplarRecord>>, String> {
    match fs::read_to_string(p) {
        Ok(raw) => parse_exemplars_json(&raw).map(Some),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("style exemplars file read error: {e}")),
    }
}

/// Core logic for `mark_style_exemplar`, callable from both Tauri commands
/// and Axum handlers.
///
/// 持有进程内文件变更锁并校验安全路径后执行 read-modify-write：
/// 仅在文件 `NotFound` 时按空列表初始化；JSON 损坏或非 `NotFound` IO 错误
/// 立即返回 `Err`，绝不覆盖原文件；append 新条目后创建 `.novel/` 并原子写盘。
pub fn do_mark_style_exemplar(
    project_path: &str,
    mark: &MarkStyleExemplarInput,
) -> Result<(), String> {
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    validate_mark_type(&mark.mark_type)?;
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;

    let p = resolve_safe_exemplars_path(project_path)?;
    let mut existing = read_exemplars_file(&p)?.unwrap_or_default();

    let exemplar = StyleExemplarRecord {
        exemplar_id: uuid::Uuid::new_v4().to_string(),
        chapter_id: mark.chapter_id.clone(),
        text: mark.text.clone(),
        mark_type: mark.mark_type.clone(),
        note: mark.note.clone(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    existing.push(exemplar);

    // 在路径安全校验之后创建 .novel/ 目录（若不存在）。
    if let Some(parent) = p.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        fs::create_dir_all(parent).ctx("Failed to create .novel dir")?;
    }

    let contents = serde_json::to_string_pretty(&existing).ctx("Failed to serialize exemplars")?;

    crate::commands::fs::write_atomic_physical_bytes(&p, contents.as_bytes())?;

    Ok(())
}

/// EPIC-001 / TASK-005: 标记一段文本为 style exemplar 并持久化
/// （Draft-first 例外 C-001，直写正式层 `.novel/style-exemplars.json`）。
///
/// Rust 侧直接 read-modify-write（与 TS loader 镜像），UI 经
/// `@/commands/exemplar` wrapper invoke 此 command。
#[tauri::command]
pub async fn mark_style_exemplar(
    project_path: String,
    mark: MarkStyleExemplarInput,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("mark_style_exemplar", async move {
        crate::app_lock::require_unlocked_async().await?;
        validate_mark_type(&mark.mark_type)?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let pp = project_path.clone();
        let mk = mark.clone();
        crate::panic_guard::run_guarded_blocking("mark_style_exemplar", move || {
            do_mark_style_exemplar(&pp, &mk)
        })
        .await
    })
    .await
}

/// Core logic for `load_style_exemplars`, callable from both Tauri commands
/// and Axum handlers.
///
/// 缺失文件（`NotFound`）→ 返回空 Vec（优雅降级，项目未标记过 exemplar 是常态）。
/// 非 `NotFound` IO 错误或损坏 JSON → 返回 `Err`（PAT-DC1：不暴露 raw JSON / 文件路径）。
pub fn do_load_style_exemplars(project_path: &str) -> Result<Vec<StyleExemplarRecord>, String> {
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Read)?;
    let p = resolve_safe_exemplars_path(project_path)?;
    Ok(read_exemplars_file(&p)?.unwrap_or_default())
}

/// EPIC-001 / TASK-005: 加载项目级 style exemplars（UI 计数显示用）。
#[tauri::command]
pub async fn load_style_exemplars(
    project_path: String,
) -> Result<Vec<StyleExemplarRecord>, String> {
    crate::panic_guard::run_guarded_async("load_style_exemplars", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        let pp = project_path.clone();
        crate::panic_guard::run_guarded_blocking("load_style_exemplars", move || {
            do_load_style_exemplars(&pp)
        })
        .await
    })
    .await
}

/// Core logic for `delete_style_exemplar`（③-6 审计补齐：标记后只增不减）。
///
/// 与 `do_mark_style_exemplar` 对称的 read-filter-rewrite：持有变更锁与路径校验后
/// 读现有 exemplars（双格式兼容），按 `exemplar_id` 过滤删除并原子写回。缺失文件
/// （`NotFound`）/不存在的目标 id 幂等返回 `Ok`；非 `NotFound` IO 错误或损坏 JSON
/// 返回 `Err`（PAT-DC1，与 load 一致）。
pub fn do_delete_style_exemplar(project_path: &str, exemplar_id: &str) -> Result<(), String> {
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    crate::fs_scope::assert_path(Path::new(project_path), crate::fs_scope::Access::Write)?;
    let p = resolve_safe_exemplars_path(project_path)?;

    let Some(parsed) = read_exemplars_file(&p)? else {
        return Ok(()); // 无可删文件，幂等成功。
    };

    let before = parsed.len();
    let filtered: Vec<StyleExemplarRecord> = parsed
        .into_iter()
        .filter(|r| r.exemplar_id != exemplar_id)
        .collect();
    if filtered.len() == before {
        return Ok(()); // id 不存在，幂等成功。
    }

    if let Some(parent) = p.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        fs::create_dir_all(parent).ctx("Failed to create .novel dir")?;
    }

    let contents = serde_json::to_string_pretty(&filtered).ctx("Failed to serialize exemplars")?;
    crate::commands::fs::write_atomic_physical_bytes(&p, contents.as_bytes())?;

    Ok(())
}

/// ③-6 审计补齐：删除/取消标记一条 style exemplar（UI 范例列表删除按钮）。
#[tauri::command]
pub async fn delete_style_exemplar(
    project_path: String,
    exemplar_id: String,
) -> Result<(), String> {
    crate::panic_guard::run_guarded_async("delete_style_exemplar", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let pp = project_path.clone();
        let id = exemplar_id.clone();
        crate::panic_guard::run_guarded_blocking("delete_style_exemplar", move || {
            do_delete_style_exemplar(&pp, &id)
        })
        .await
    })
    .await
}

#[cfg(test)]
#[path = "exemplar_commands_tests.rs"]
mod tests;
