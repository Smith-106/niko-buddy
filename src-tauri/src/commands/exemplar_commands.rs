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
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create .novel dir: {e}"))?;
    }

    let contents = serde_json::to_string_pretty(&existing)
        .map_err(|e| format!("Failed to serialize exemplars: {e}"))?;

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
        validate_mark_type(&mark.mark_type)?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let pp = project_path.clone();
        let mk = mark.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("mark_style_exemplar", || {
                do_mark_style_exemplar(&pp, &mk)
            })
        })
        .await
        .map_err(|e| format!("mark_style_exemplar blocking task join error: {e}"))?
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
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        let pp = project_path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("load_style_exemplars", || do_load_style_exemplars(&pp))
        })
        .await
        .map_err(|e| format!("load_style_exemplars blocking task join error: {e}"))?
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
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create .novel dir: {e}"))?;
    }

    let contents = serde_json::to_string_pretty(&filtered)
        .map_err(|e| format!("Failed to serialize exemplars: {e}"))?;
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
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Write)?;
        let pp = project_path.clone();
        let id = exemplar_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::panic_guard::run_guarded("delete_style_exemplar", || {
                do_delete_style_exemplar(&pp, &id)
            })
        })
        .await
        .map_err(|e| format!("delete_style_exemplar blocking task join error: {e}"))?
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_project_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "niko-buddy-exemplar-{}-{}",
            label,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validate_mark_type_accepts_known_types() {
        for kind in ["style", "voice", "pacing", "thrill", "pull", "consistency"] {
            assert!(
                validate_mark_type(kind).is_ok(),
                "expected {kind} to be valid"
            );
        }
    }

    #[test]
    fn validate_mark_type_rejects_unknown_type() {
        let err = validate_mark_type("tone").unwrap_err();
        assert!(err.contains("invalid markType"));
        assert!(!err.contains("/.novel/")); // PAT-DC1: no path leak
    }

    #[test]
    fn do_mark_style_exemplar_creates_file_when_missing() {
        let dir = tmp_project_dir("create");
        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "风穿过竹林".to_string(),
            mark_type: "style".to_string(),
            note: Some("good imagery".to_string()),
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].chapter_id, "ch-1");
        assert_eq!(loaded[0].mark_type, "style");
        assert_eq!(loaded[0].text, "风穿过竹林");
        assert!(!loaded[0].exemplar_id.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_mark_style_exemplar_appends_to_existing() {
        let dir = tmp_project_dir("append");
        let mark1 = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "第一段".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };
        let mark2 = MarkStyleExemplarInput {
            chapter_id: "ch-2".to_string(),
            text: "第二段".to_string(),
            mark_type: "voice".to_string(),
            note: None,
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark1).unwrap();
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark2).unwrap();

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[1].chapter_id, "ch-2");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_mark_style_exemplar_accepts_thrill_pull_consistency() {
        let dir = tmp_project_dir("six-types");
        let cases = [
            ("ch-1", "抑扬顿挫爽点", "thrill"),
            ("ch-2", "章末悬念钩子", "pull"),
            ("ch-3", "前后设定一致", "consistency"),
        ];
        for (chapter, text, mark_type) in cases {
            let mark = MarkStyleExemplarInput {
                chapter_id: chapter.to_string(),
                text: text.to_string(),
                mark_type: mark_type.to_string(),
                note: None,
            };
            do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();
        }

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(loaded.len(), 3);
        let types: Vec<&str> = loaded.iter().map(|r| r.mark_type.as_str()).collect();
        assert_eq!(types, vec!["thrill", "pull", "consistency"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_mark_style_exemplar_rejects_invalid_mark_type() {
        let dir = tmp_project_dir("reject");
        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "x".to_string(),
            mark_type: "tone".to_string(),
            note: None,
        };
        let err = do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap_err();
        assert!(err.contains("invalid markType"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_mark_style_exemplar_corrupt_returns_err_and_preserves_bytes() {
        let dir = tmp_project_dir("corrupt-mark");
        fs::create_dir_all(dir.join(".novel")).unwrap();
        let file_path = dir.join(".novel/style-exemplars.json");
        let original = b"{not json";
        fs::write(&file_path, original).unwrap();

        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "x".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };
        let err = do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap_err();
        assert_eq!(err, "style exemplars file is corrupt");
        assert!(!err.contains("{not"));
        assert!(!err.contains("/.novel/"));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_load_style_exemplars_returns_empty_when_missing() {
        let dir = tmp_project_dir("empty");
        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert!(loaded.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_load_style_exemplars_corrupt_throws_sanitized_error() {
        let dir = tmp_project_dir("corrupt-load");
        fs::create_dir_all(dir.join(".novel")).unwrap();
        fs::write(dir.join(".novel/style-exemplars.json"), "{not json").unwrap();

        let err = do_load_style_exemplars(dir.to_str().unwrap()).unwrap_err();
        assert_eq!(err, "style exemplars file is corrupt");
        // PAT-DC1: no raw JSON / file path leak
        assert!(!err.contains("{not"));
        assert!(!err.contains("/.novel/"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_load_style_exemplars_unwraps_wrapped_object_with_aliases() {
        let dir = tmp_project_dir("wrapped-load");
        fs::create_dir_all(dir.join(".novel")).unwrap();
        fs::write(
            dir.join(".novel/style-exemplars.json"),
            r#"{"$schema":"https://example.test/style-exemplars.schema.json","exemplars":[
                {"id":"EX-001","chapterId":"ch1","text":"种子段落 1","markType":"style","note":"n","markedAt":"2026-07-10T00:00:00Z"},
                {"id":"EX-002","chapterId":"ch1","text":"种子段落 2","markType":"voice","markedAt":"2026-07-10T00:01:00Z"}
            ]}"#,
        )
        .unwrap();

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(loaded.len(), 2);
        // 字段别名映射：id→exemplar_id、markedAt→created_at
        assert_eq!(loaded[0].exemplar_id, "EX-001");
        assert_eq!(loaded[0].created_at, "2026-07-10T00:00:00Z");
        assert_eq!(loaded[1].exemplar_id, "EX-002");
        assert_eq!(loaded[1].created_at, "2026-07-10T00:01:00Z");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_mark_style_exemplar_appends_to_wrapped_file_without_overwrite() {
        let dir = tmp_project_dir("wrapped-append");
        fs::create_dir_all(dir.join(".novel")).unwrap();
        fs::write(
            dir.join(".novel/style-exemplars.json"),
            r#"{"$schema":"https://example.test/style-exemplars.schema.json","exemplars":[
                {"id":"EX-001","chapterId":"ch1","text":"种子段落 1","markType":"style","markedAt":"2026-07-10T00:00:00Z"}
            ]}"#,
        )
        .unwrap();

        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-2".to_string(),
            text: "新段落".to_string(),
            mark_type: "pacing".to_string(),
            note: None,
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        // 1 条种子 + 1 条新增 = 2，不得被重建覆盖为 1。
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].exemplar_id, "EX-001");
        assert_eq!(loaded[1].mark_type, "pacing");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_delete_style_exemplar_removes_target_only() {
        let dir = tmp_project_dir("delete");
        let mark1 = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "第一段".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };
        let mark2 = MarkStyleExemplarInput {
            chapter_id: "ch-2".to_string(),
            text: "第二段".to_string(),
            mark_type: "voice".to_string(),
            note: None,
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark1).unwrap();
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark2).unwrap();

        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        let victim = loaded[0].exemplar_id.clone();
        let keeper = loaded[1].exemplar_id.clone();

        do_delete_style_exemplar(dir.to_str().unwrap(), &victim).unwrap();
        let after = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].exemplar_id, keeper);
        assert_ne!(after[0].exemplar_id, victim);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_delete_style_exemplar_is_idempotent() {
        let dir = tmp_project_dir("delete-idempotent");
        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "x".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };
        do_mark_style_exemplar(dir.to_str().unwrap(), &mark).unwrap();
        let loaded = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        let id = loaded[0].exemplar_id.clone();

        // 删不存在的 id → 幂等 Ok，文件内容不变。
        do_delete_style_exemplar(dir.to_str().unwrap(), "no-such-id").unwrap();
        let after = do_load_style_exemplars(dir.to_str().unwrap()).unwrap();
        assert_eq!(after.len(), 1);

        // 删除后再次删除同一 id → 仍然 Ok（目标已不存在）。
        do_delete_style_exemplar(dir.to_str().unwrap(), &id).unwrap();
        assert!(do_delete_style_exemplar(dir.to_str().unwrap(), &id).is_ok());
        assert!(do_load_style_exemplars(dir.to_str().unwrap())
            .unwrap()
            .is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_delete_style_exemplar_missing_file_is_ok() {
        let dir = tmp_project_dir("delete-missing");
        assert!(do_delete_style_exemplar(dir.to_str().unwrap(), "x").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn do_delete_style_exemplar_corrupt_throws_sanitized_error() {
        let dir = tmp_project_dir("delete-corrupt");
        fs::create_dir_all(dir.join(".novel")).unwrap();
        let file_path = dir.join(".novel/style-exemplars.json");
        let original = b"{not json";
        fs::write(&file_path, original).unwrap();

        let err = do_delete_style_exemplar(dir.to_str().unwrap(), "x").unwrap_err();
        assert_eq!(err, "style exemplars file is corrupt");
        assert!(!err.contains("{not"));
        assert!(!err.contains("/.novel/"));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_parent_traversal_across_all_entrypoints() {
        let dir = tmp_project_dir("traversal");
        let sub_dir = dir.join("sub");
        fs::create_dir_all(&sub_dir).unwrap();
        let escape_dir = dir.join("escape-target");
        let traversal_under_tmp = format!("{}/../escape-target", sub_dir.to_string_lossy());
        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "x".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };

        for bad_path in [traversal_under_tmp.as_str(), "../escape-target"] {
            assert!(
                do_load_style_exemplars(bad_path).is_err(),
                "load must reject traversal path: {bad_path}"
            );
            assert!(
                do_mark_style_exemplar(bad_path, &mark).is_err(),
                "mark must reject traversal path: {bad_path}"
            );
            assert!(
                do_delete_style_exemplar(bad_path, "EX-1").is_err(),
                "delete must reject traversal path: {bad_path}"
            );
        }

        assert!(
            !escape_dir.exists(),
            "rejected traversal must not create sibling directory"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn io_read_error_when_target_is_directory_returns_err_without_overwrite() {
        let dir = tmp_project_dir("dir-read-err");
        let target_as_dir = dir.join(".novel/style-exemplars.json");
        fs::create_dir_all(&target_as_dir).unwrap();
        let sentinel = target_as_dir.join("keep.txt");
        fs::write(&sentinel, "sentinel").unwrap();

        let mark = MarkStyleExemplarInput {
            chapter_id: "ch-1".to_string(),
            text: "x".to_string(),
            mark_type: "style".to_string(),
            note: None,
        };
        let pp = dir.to_str().unwrap();

        let load_err = do_load_style_exemplars(pp).unwrap_err();
        assert!(load_err.contains("style exemplars file read error"));

        let mark_err = do_mark_style_exemplar(pp, &mark).unwrap_err();
        assert!(mark_err.contains("style exemplars file read error"));

        let delete_err = do_delete_style_exemplar(pp, "EX-1").unwrap_err();
        assert!(delete_err.contains("style exemplars file read error"));

        assert!(target_as_dir.is_dir());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "sentinel");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_mark_load_delete_load_roundtrip() {
        let dir = tmp_project_dir("atomic-roundtrip");
        let pp = dir.to_str().unwrap();

        do_mark_style_exemplar(
            pp,
            &MarkStyleExemplarInput {
                chapter_id: "ch-1".to_string(),
                text: "起承转合".to_string(),
                mark_type: "pacing".to_string(),
                note: Some("note-1".to_string()),
            },
        )
        .unwrap();
        do_mark_style_exemplar(
            pp,
            &MarkStyleExemplarInput {
                chapter_id: "ch-2".to_string(),
                text: "留白余韵".to_string(),
                mark_type: "style".to_string(),
                note: None,
            },
        )
        .unwrap();

        let loaded = do_load_style_exemplars(pp).unwrap();
        assert_eq!(loaded.len(), 2);
        let first_id = loaded[0].exemplar_id.clone();
        let second_id = loaded[1].exemplar_id.clone();

        do_delete_style_exemplar(pp, &first_id).unwrap();
        let after_first_delete = do_load_style_exemplars(pp).unwrap();
        assert_eq!(after_first_delete.len(), 1);
        assert_eq!(after_first_delete[0].exemplar_id, second_id);

        do_delete_style_exemplar(pp, &second_id).unwrap();
        let after_second_delete = do_load_style_exemplars(pp).unwrap();
        assert!(after_second_delete.is_empty());

        let leftovers: Vec<String> = fs::read_dir(dir.join(".novel"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "unexpected temp files: {leftovers:?}");

        let _ = fs::remove_dir_all(&dir);
    }
}
