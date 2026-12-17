use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

// `memory.write` —— 当前**明确拒绝**（应用没有记忆草稿审阅入口）。
//
// 保留注册是为了给调用方一个说清原因的答复，而不是让它对着 "unknown tool" 猜。
// 详见 `src/lib/mcp/draft-actions.ts` 文件头的推导。

// ───────────────────────── P3：直写 + 快照 + 回滚 ─────────────────────────

/// 一次外部直写的审计记录（append-only JSONL 的一行）。
///
/// 与 `settings.set` 那条共用同一个文件、同一套 hash 口径，靠 `kind` 区分：
/// `direct_write` / `undo`（提交）与 `direct_write_intent` / `undo_intent`（意图，
/// 先于目标写入落盘；意图 ≠ 已完成，读者不得自动视为完成或回放）。
/// 没有 `kind` 的是 P1 的设置写入（历史条目，不回溯改）。
#[derive(Debug, serde::Serialize)]
pub(super) struct DirectWriteAudit<'a> {
    pub(super) ts: String,
    pub(super) source: &'a str,
    pub(super) tool: &'a str,
    pub(super) kind: &'a str,
    pub(super) path: &'a str,
    pub(super) before_hash: String,
    pub(super) after_hash: String,
    /// 回滚所需的快照 id；`null` 表示该目标按矩阵不需要快照（草稿 / 缓存）。
    pub(super) snapshot_ref: Option<String>,
}

/// 打开审计文件（fail-closed：拿不到审计落点就不许写）。
pub(super) fn open_audit_log(project: &Path) -> Result<(std::fs::File, PathBuf), ToolError> {
    let audit_path =
        crate::mcp_server::writes::external_audit_path(project).map_err(ToolError::internal)?;
    let audit_dir = audit_path
        .parent()
        .ok_or_else(|| ToolError::internal("审计路径没有父目录"))?;
    std::fs::create_dir_all(audit_dir).map_err(|e| {
        ToolError::internal(format!(
            "无法创建审计目录 {}: {e}；为安全起见本次写入未执行",
            audit_dir.display()
        ))
    })?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&audit_path)
        .map_err(|e| {
            ToolError::internal(format!(
                "审计文件不可写 {}: {e}；为安全起见本次写入未执行",
                audit_path.display()
            ))
        })?;
    Ok((file, audit_path))
}

pub(super) fn sync_audit_line(
    file: &mut std::fs::File,
    record: &impl serde::Serialize,
) -> Result<(), String> {
    use std::io::Write;
    let mut line = serde_json::to_string(record).map_err(|e| format!("审计记录序列化失败: {e}"))?;
    line.push('\n');
    file.write_all(line.as_bytes())
        .and_then(|()| file.sync_data())
        .map_err(|e| format!("审计落盘失败: {e}"))
}

pub(super) fn append_audit_line(
    file: &mut std::fs::File,
    record: &DirectWriteAudit<'_>,
) -> Result<(), String> {
    sync_audit_line(file, record)
}

/// 已存在文件的 hash；文件不存在返回 `None`（而不是空串——两者语义不同）。
pub(super) fn file_hash(path: &std::path::Path) -> Result<Option<String>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(crate::mcp_server::writes::sha256_hex(&bytes))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("无法读取 {} 以计算 hash: {e}", path.display())),
    }
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct UndoAuditIdentity {
    #[serde(rename = "kind")]
    pub(super) _kind: String,
    pub(super) path: String,
    pub(super) snapshot_ref: String,
    pub(super) before_hash: String,
    pub(super) after_hash: String,
}

#[derive(Debug)]
pub(super) struct PendingDirectWrite {
    pub(super) entry: Value,
    pub(super) identity: Result<UndoAuditIdentity, serde_json::Error>,
}

fn normalize_audit_hash(raw: &str) -> Option<String> {
    if raw.eq_ignore_ascii_case("absent") {
        None
    } else {
        Some(raw.to_ascii_lowercase())
    }
}

fn audit_path_key(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(crate::commands::file_sync_watch::normalize_path_key(path))
    } else {
        path.to_path_buf()
    }
}

/// 把审计行里的 `direct_write` 条目读出来（回滚用），并对未配对悬挂的
/// `direct_write_intent` / `undo_intent` 结合磁盘 `file_hash` 执行崩溃恢复对账：
/// * 若悬挂 `undo_intent` 对应磁盘（或后续已提交写入的 `before_hash`）已到达其 `after_hash`，
///   则视为回滚已落盘并在撤销栈中摘除该快照；
/// * 若悬挂 `direct_write_intent` 对应磁盘（或后续已提交写入的 `before_hash`）已到达其 `after_hash`，
///   则将其按原写入顺序恢复进可回滚队列，避免崩溃后失去 `undo_last` 能力；
/// * 若磁盘仍停留在变更前或路径校验失败（fail-closed），绝不把未落地意图误认作已提交。
#[derive(Clone, Copy, PartialEq, Eq)]
enum AuditEventKind {
    DirectWrite,
    DirectWriteIntent,
    Undo,
    UndoIntent,
}

struct ParsedAuditEvent {
    kind: AuditEventKind,
    entry: Value,
    identity: Result<UndoAuditIdentity, serde_json::Error>,
}

fn parse_direct_write_audit_events(
    text: &str,
) -> (Vec<ParsedAuditEvent>, HashSet<String>, HashSet<String>) {
    let mut events = Vec::new();
    let mut committed_direct_refs = HashSet::new();
    let mut committed_undo_refs = HashSet::new();

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            // 坏行跳过而不是整体失败：审计是 append-only 的历史，一行损坏不该让
            // 全部回滚能力失效。坏行也不会造成错误回滚（它没有可用的 snapshot_ref）。
            continue;
        };
        let kind = match value.get("kind").and_then(|v| v.as_str()) {
            Some("direct_write") => AuditEventKind::DirectWrite,
            Some("direct_write_intent") => AuditEventKind::DirectWriteIntent,
            Some("undo") => AuditEventKind::Undo,
            Some("undo_intent") => AuditEventKind::UndoIntent,
            _ => continue,
        };
        // Value 会折叠重复键；单独解析审计身份，拒绝重复或非字符串的必填字段。
        let identity: Result<UndoAuditIdentity, serde_json::Error> = serde_json::from_str(line);
        match kind {
            AuditEventKind::DirectWrite => {
                if let Ok(ref id) = identity {
                    committed_direct_refs.insert(id.snapshot_ref.clone());
                } else if let Some(reference) = value.get("snapshot_ref").and_then(|v| v.as_str()) {
                    committed_direct_refs.insert(reference.to_string());
                }
            }
            AuditEventKind::Undo => {
                if let Ok(ref id) = identity {
                    committed_undo_refs.insert(id.snapshot_ref.clone());
                } else if let Some(reference) = value.get("snapshot_ref").and_then(|v| v.as_str()) {
                    committed_undo_refs.insert(reference.to_string());
                }
            }
            AuditEventKind::DirectWriteIntent | AuditEventKind::UndoIntent => {}
        }
        events.push(ParsedAuditEvent {
            kind,
            entry: value,
            identity,
        });
    }
    (events, committed_direct_refs, committed_undo_refs)
}

fn check_intent_matches_expected_state(
    canonical_proj: &Path,
    id: &UndoAuditIdentity,
    expected_state_by_path: &mut HashMap<PathBuf, Option<String>>,
) -> Option<(PathBuf, Option<String>)> {
    let physical = crate::mcp_server::writes::resolve_external_truth_target(
        canonical_proj,
        Path::new(&id.path),
    )
    .ok()?;
    let key = audit_path_key(&physical);
    if !expected_state_by_path.contains_key(&key) {
        let disk = file_hash(&physical).ok()?;
        expected_state_by_path.insert(key.clone(), disk.map(|h| h.to_ascii_lowercase()));
    }
    let want_after = normalize_audit_hash(&id.after_hash);
    let want_before = normalize_audit_hash(&id.before_hash);
    if want_before != want_after && expected_state_by_path.get(&key) == Some(&want_after) {
        Some((key, want_before))
    } else {
        None
    }
}

fn reconcile_dangling_audit_intents(
    project: &Path,
    events: &[ParsedAuditEvent],
    committed_direct_refs: &HashSet<String>,
    undone: &mut HashSet<String>,
) -> HashSet<usize> {
    let mut recovered_direct_indices = HashSet::new();
    let Ok(canonical_proj) = crate::mcp_server::writes::canonical_project(project) else {
        return recovered_direct_indices;
    };
    let mut expected_state_by_path: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut recovered_direct_refs = HashSet::new();

    for (idx, ev) in events.iter().enumerate().rev() {
        let Ok(ref id) = ev.identity else {
            continue;
        };
        match ev.kind {
            AuditEventKind::DirectWrite | AuditEventKind::Undo => {
                if let Ok(physical) = crate::mcp_server::writes::resolve_external_truth_target(
                    &canonical_proj,
                    Path::new(&id.path),
                ) {
                    expected_state_by_path.insert(
                        audit_path_key(&physical),
                        normalize_audit_hash(&id.before_hash),
                    );
                }
            }
            AuditEventKind::UndoIntent => {
                if !undone.contains(&id.snapshot_ref) {
                    if let Some((key, want_before)) = check_intent_matches_expected_state(
                        &canonical_proj,
                        id,
                        &mut expected_state_by_path,
                    ) {
                        undone.insert(id.snapshot_ref.clone());
                        expected_state_by_path.insert(key, want_before);
                    }
                }
            }
            AuditEventKind::DirectWriteIntent => {
                if !committed_direct_refs.contains(&id.snapshot_ref)
                    && !recovered_direct_refs.contains(&id.snapshot_ref)
                {
                    if let Some((key, want_before)) = check_intent_matches_expected_state(
                        &canonical_proj,
                        id,
                        &mut expected_state_by_path,
                    ) {
                        recovered_direct_indices.insert(idx);
                        recovered_direct_refs.insert(id.snapshot_ref.clone());
                        expected_state_by_path.insert(key, want_before);
                    }
                }
            }
        }
    }
    recovered_direct_indices
}

pub(super) fn read_direct_writes(project: &Path) -> Result<Vec<PendingDirectWrite>, ToolError> {
    let audit_path =
        crate::mcp_server::writes::external_audit_path(project).map_err(ToolError::internal)?;
    let text = match std::fs::read_to_string(&audit_path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ToolError::internal(
                "还没有任何外部直写记录（审计文件不存在），没有可回滚的内容".to_string(),
            ))
        }
        Err(e) => {
            return Err(ToolError::internal(format!(
                "审计文件不可读 {}: {e}",
                audit_path.display()
            )))
        }
    };

    let (events, committed_direct_refs, mut undone) = parse_direct_write_audit_events(&text);
    let has_dangling_intent = events.iter().any(|ev| match ev.kind {
        AuditEventKind::DirectWriteIntent => ev
            .identity
            .as_ref()
            .is_ok_and(|id| !committed_direct_refs.contains(&id.snapshot_ref)),
        AuditEventKind::UndoIntent => ev
            .identity
            .as_ref()
            .is_ok_and(|id| !undone.contains(&id.snapshot_ref)),
        AuditEventKind::DirectWrite | AuditEventKind::Undo => false,
    });

    let recovered_direct_indices = if has_dangling_intent {
        reconcile_dangling_audit_intents(project, &events, &committed_direct_refs, &mut undone)
    } else {
        HashSet::new()
    };

    // 保持写入顺序，只留下已提交（或经磁盘哈希对账恢复）且还没被撤销的。
    Ok(events
        .into_iter()
        .enumerate()
        .filter_map(|(idx, ev)| {
            let keep = match ev.kind {
                AuditEventKind::DirectWrite => true,
                AuditEventKind::DirectWriteIntent => recovered_direct_indices.contains(&idx),
                AuditEventKind::Undo | AuditEventKind::UndoIntent => false,
            };
            if !keep {
                return None;
            }
            let not_undone = ev
                .identity
                .as_ref()
                .map(|identity| !undone.contains(&identity.snapshot_ref))
                .unwrap_or(true);
            if not_undone {
                Some(PendingDirectWrite {
                    entry: ev.entry,
                    identity: ev.identity,
                })
            } else {
                None
            }
        })
        .collect())
}

/// 外部直写的统一入口：**快照 → 写 → 审计**，任一环失败就明确报错。
///
/// ## 为什么审计文件必须在动目标之前打开
///
/// 顺序反过来（先写再开审计）一旦落盘失败，就会出现「正文已改、但没有任何痕迹」
/// 的状态——这正是 C-008 要防的那一种。先开文件把这种情况挡在写入之前。
///
/// 虚拟路径只映射一次，按活动项目验证后固定物理路径供快照、原子写入和回读使用。
pub(super) fn direct_write(
    project_path: &str,
    tool: &'static str,
    virtual_path: &str,
    contents: &str,
) -> Result<Value, ToolError> {
    direct_write_with_audit(
        project_path,
        tool,
        virtual_path,
        contents,
        append_audit_line,
    )
}

pub(super) fn direct_write_with_audit(
    project_path: &str,
    tool: &'static str,
    virtual_path: &str,
    contents: &str,
    append: impl Fn(&mut std::fs::File, &DirectWriteAudit<'_>) -> Result<(), String>,
) -> Result<Value, ToolError> {
    let _mutation = crate::commands::fs::lock_file_mutations().map_err(ToolError::internal)?;
    let project = crate::mcp_server::writes::canonical_project(Path::new(project_path))
        .map_err(ToolError::internal)?;
    let mapped = crate::commands::fs::resolve_project_storage_path(virtual_path)
        .map_err(|e| ToolError::internal(format!("目标路径不合法（{virtual_path}）: {e}")))?;
    let physical =
        crate::mcp_server::writes::resolve_external_truth_target(&project, Path::new(&mapped))
            .map_err(ToolError::permission)?;

    let (mut audit_file, audit_path) = open_audit_log(&project)?;
    let snapshot = crate::mcp_server::writes::create_snapshot(&project, &physical)
        .map_err(|e| ToolError::internal(format!("{e}；为安全起见本次写入未执行")))?;
    // 复用 create_snapshot 在持有 FILE_MUTATION_LOCK 期间算出的写前哈希，避免重复整文件读取。
    let before = snapshot.existed.then_some(snapshot.hash);
    let parent = physical
        .parent()
        .ok_or_else(|| ToolError::internal("直写目标没有父目录"))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| ToolError::internal(format!("无法创建直写目标父目录: {e}")))?;

    let bytes = contents.as_bytes();
    let expected_after = crate::mcp_server::writes::sha256_hex(bytes);
    let intent = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool,
        kind: "direct_write_intent",
        path: &snapshot.target,
        before_hash: before.clone().unwrap_or_else(|| "absent".to_string()),
        after_hash: expected_after.clone(),
        snapshot_ref: Some(snapshot.id.clone()),
    };
    append(&mut audit_file, &intent)
        .map_err(|e| ToolError::internal(format!("写入意图未能同步到审计，未执行目标写入: {e}")))?;
    crate::commands::fs::write_atomic_physical_bytes(&physical, bytes)
        .map_err(|e| ToolError::internal(format!("写入失败（目标未改动）: {e}")))?;
    let readback = file_hash(&physical);

    // rename 已发生：即使回读见到更晚的内容，审计也只记录本次实际提交的字节身份。
    let record = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        kind: "direct_write",
        ..intent
    };
    if let Err(e) = append(&mut audit_file, &record) {
        return Err(ToolError::internal(format!(
            "写入已生效，但审计落盘失败: {e}。写入意图和快照已保留，请检查 {} 的可写性。快照: {}",
            audit_path.display(),
            snapshot.id
        )));
    }
    let after =
        readback.map_err(|e| ToolError::internal(format!("写入已审计，但无法回读校验: {e}")))?;
    if after.as_deref() != Some(expected_after.as_str()) {
        return Err(ToolError::internal(format!(
            "写入已审计，但回读冲突：{} 已不是本次直写的内容，请手工核对",
            physical.display()
        )));
    }

    // 目标写入与回读校验完成后立即释放全局 FILE_MUTATION_LOCK；
    // 快照生命周期遵循严格锁序 FILE_MUTATION_LOCK -> SNAPSHOT_PRUNE_LOCK（读锁用于 create/restore/list，写锁用于 prune）。
    drop(_mutation);

    // 先留下回滚所需的审计身份，再尝试维护；清理失败不能丢掉已提交写入的记录。
    let pruned =
        crate::mcp_server::writes::prune_snapshots(&project, crate::mcp_server::writes::now_ms())
            .map_err(|e| {
            ToolError::internal(format!(
                "写入已完成并审计，但快照裁剪失败: {e}（仅影响旧快照清理）"
            ))
        })?;

    Ok(json!({
        "path": snapshot.target,
        "virtualPath": virtual_path,
        "chars": contents.chars().count(),
        "beforeHash": before,
        "afterHash": after,
        "snapshotRef": snapshot.id,
        "prunedSnapshots": pruned,
        "audit": { "path": audit_path.display().to_string() },
        "note": "已直接写入正式文件（未经草稿确认）。可用 undo_last 回滚。",
    }))
}

/// 从 `formal-path` 响应或已验证的会话绑定路径提取项目根目录，消除多余的 `project` 往返。
async fn resolve_direct_write_project_path(
    ctx: &ToolContext,
    resolved: &Value,
) -> Result<String, ToolError> {
    if let Some(inline_project_path) = resolved
        .get("projectPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let inline_val = json!({ "projectPath": inline_project_path });
        return ctx
            .project_path_with(|| async move { Ok(inline_val) })
            .await;
    }
    if let (Some(sid), Some(sessions)) = (ctx.session_id(), ctx.sessions()) {
        if let Some(bound) = sessions.bound_project_of(sid) {
            return Ok(bound);
        }
    }
    ctx.project_path().await
}

/// `chapter.write_direct` —— 直写正式章节正文（P3，需 full scope）。
///
/// 与 `chapter.write` 的区别：那个写草稿区（默认模式，需用户 accept），这个直接改
/// 正式正文。C-002 修订后这条路是允许的，代价是必须留审计与快照。
pub struct ChapterWriteDirectTool;

impl crate::mcp_server::registry::McpTool for ChapterWriteDirectTool {
    fn name(&self) -> &'static str {
        "chapter.write_direct"
    }

    fn description(&self) -> &'static str {
        "Write a chapter's formal text directly (bypasses Draft-first, no draft, no user confirmation). Requires full scope, which must be granted per-session in Settings > External Control. Every write snapshots the previous content and appends to .novel/audit/external-writes.jsonl; undo_last can roll it back. Prefer chapter.write (draft) unless the user explicitly asked for direct writes."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "chapterName": { "type": "string", "description": "Chapter name; becomes <project>/wiki/chapters/<chapterName>.md" },
                "content": { "type": "string", "description": "Full chapter text (replaces the file, does not append)" }
            },
            "required": ["chapterName", "content"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let chapter_name = require_str(args, "chapter.write_direct", "chapterName")?;
            let content = require_str(args, "chapter.write_direct", "content")?.to_string();
            let resolved = ctx
                .bridge_query(StateQuery::new("formal-path").with_params(json!({
                    "kind": "chapter",
                    "name": chapter_name,
                })))
                .await?;
            let path = resolved
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::internal("状态桥没有返回正式章节路径"))?
                .to_string();
            let project_path = resolve_direct_write_project_path(ctx, &resolved).await?;
            tokio::task::spawn_blocking(move || {
                direct_write(&project_path, "chapter.write_direct", &path, &content)
            })
            .await
            .map_err(|e| ToolError::internal(format!("chapter.write_direct 后台任务异常: {e}")))?
        })
    }
}

/// `memory.write` —— 直写正式记忆（P3，需 full scope）。
///
/// P2 阶段这里是「明确拒绝」，因为当时没有记忆草稿的审阅入口，写进任何草稿目录都
/// 没人看得到。C-002 修订后有了另一条正路：带审计与快照的**直写**——它不再依赖
/// 草稿收件箱，代价是必须可回滚。于是这里从"拒绝"改成"需要 full scope 的直写"。
pub struct MemoryWriteTool;

impl crate::mcp_server::registry::McpTool for MemoryWriteTool {
    fn name(&self) -> &'static str {
        "memory.write"
    }

    fn description(&self) -> &'static str {
        "Write one formal memory entry directly (bypasses Draft-first, no draft confirmation). Requires full scope, which must be granted per-session in Settings > External Control. Every write snapshots the previous content and appends to .novel/audit/external-writes.jsonl; undo_last can roll it back."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Memory entry name; becomes <project>/wiki/memory/<name>.md" },
                "content": { "type": "string", "description": "Memory entry body (replaces the file)" }
            },
            "required": ["name", "content"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let name = require_str(args, "memory.write", "name")?;
            let content = require_str(args, "memory.write", "content")?.to_string();
            let resolved = ctx
                .bridge_query(StateQuery::new("formal-path").with_params(json!({
                    "kind": "memory",
                    "name": name,
                })))
                .await?;
            let path = resolved
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::internal("状态桥没有返回正式记忆路径"))?
                .to_string();
            let project_path = resolve_direct_write_project_path(ctx, &resolved).await?;
            tokio::task::spawn_blocking(move || {
                direct_write(&project_path, "memory.write", &path, &content)
            })
            .await
            .map_err(|e| ToolError::internal(format!("memory.write 后台任务异常: {e}")))?
        })
    }
}

pub(super) fn undo_direct_writes(project_path: &str, n: usize) -> Result<Value, ToolError> {
    let _mutation = crate::commands::fs::lock_file_mutations().map_err(ToolError::internal)?;
    let project = crate::mcp_server::writes::canonical_project(Path::new(project_path))
        .map_err(ToolError::internal)?;
    let writes = read_direct_writes(&project)?;
    if writes.is_empty() {
        return Err(ToolError::internal(
            "没有可回滚的外部直写记录（审计里没有 kind=direct_write 的条目）",
        ));
    }
    let (mut audit_file, audit_path) = open_audit_log(&project)?;
    let mut restored = Vec::new();
    let mut failures = Vec::new();
    let mut failed_paths = HashSet::new();
    let path_key = |path: &Path| {
        if cfg!(windows) {
            PathBuf::from(crate::commands::file_sync_watch::normalize_path_key(path))
        } else {
            path.to_path_buf()
        }
    };

    // 从最新往回退：只要该实际路径的一步失败，就不能跳过它去退更老的写入。
    for pending in writes.iter().rev().take(n) {
        let target = pending
            .identity
            .as_ref()
            .ok()
            .map(|identity| identity.path.as_str())
            .or_else(|| pending.entry.get("path").and_then(Value::as_str))
            .unwrap_or_default();
        let raw_key = path_key(Path::new(target));
        let mut resolved_key = None;
        let outcome = (|| -> Result<Value, String> {
            if target.is_empty() {
                return Err("审计条目缺少目标路径，无法回滚".into());
            }
            let skipped = "同一目标较新的记录回滚失败，未尝试这条更早的记录";
            if failed_paths.contains(&raw_key) {
                return Err(skipped.into());
            }
            let physical = crate::mcp_server::writes::resolve_external_truth_target(
                &project,
                Path::new(target),
            )?;
            let key = path_key(&physical);
            if failed_paths.contains(&key) {
                return Err(skipped.into());
            }
            resolved_key = Some(key);
            let identity = pending
                .identity
                .as_ref()
                .map_err(|e| format!("审计条目缺少或含有歧义的必填字段，无法回滚: {e}"))?;
            let intent = DirectWriteAudit {
                ts: chrono::Utc::now().to_rfc3339(),
                source: "external_agent",
                tool: "undo_last",
                kind: "undo_intent",
                path: &identity.path,
                before_hash: identity.after_hash.to_ascii_lowercase(),
                after_hash: identity.before_hash.to_ascii_lowercase(),
                snapshot_ref: Some(identity.snapshot_ref.clone()),
            };
            append_audit_line(&mut audit_file, &intent)
                .map_err(|e| format!("回滚意图未能同步到审计，未执行还原: {e}"))?;
            let result = crate::mcp_server::writes::restore_snapshot(
                &project,
                &identity.snapshot_ref,
                &physical,
                &identity.before_hash,
                &identity.after_hash,
            )?;
            let after_hash = if result.existed {
                result.hash
            } else {
                "absent".to_owned()
            };
            let record = DirectWriteAudit {
                ts: chrono::Utc::now().to_rfc3339(),
                kind: "undo",
                path: &result.target,
                after_hash,
                ..intent
            };
            append_audit_line(&mut audit_file, &record)
                .map_err(|e| format!("已还原但审计落盘失败: {e}；回滚意图和快照已保留"))?;
            Ok(json!({
                "path": target,
                "snapshotRef": identity.snapshot_ref,
                "restoredTo": if result.existed { "content" } else { "absent" },
                "hash": record.after_hash,
                "bytes": result.bytes,
                "undoneTs": pending.entry.get("ts").cloned().unwrap_or(Value::Null),
            }))
        })();
        match outcome {
            Ok(item) => restored.push(item),
            Err(reason) => {
                if !target.is_empty() {
                    failed_paths.insert(raw_key);
                    failed_paths.extend(resolved_key);
                }
                failures.push(json!({ "path": target, "reason": reason }));
            }
        }
    }

    if !failures.is_empty() {
        return Err(ToolError::internal(format!(
            "回滚未全部成功：{} 项已还原，{} 项失败。已还原项：{}。失败项：{}。审计：{}",
            restored.len(),
            failures.len(),
            json!(restored),
            json!(failures),
            audit_path.display()
        )));
    }

    Ok(json!({
        "requested": n,
        "rolledBack": restored.len(),
        "items": restored,
        "audit": { "path": audit_path.display().to_string() },
    }))
}

/// `undo_last` —— 回滚最近 n 次外部直写（P3，需 full scope）。
///
/// ## 语义：这是一个栈，不是「最后 N 条直写」
///
/// 已经回滚过的直写会从候选里摘掉（按审计里的 `kind=undo` 条目判定）。否则连调
/// 两次 `undo_last(1)` 会重复还原同一条——用户以为退了两步，实际只退了一步，
/// 而第二次调用还"成功"返回了。真机验收就是靠这一条发现该问题的。
///
/// ## 为什么回滚也要记审计
///
/// 回滚本身是一次写入，而且是最容易出问题的一次（它会把用户没看过的旧内容盖回
/// 正式文件）。不记下来，"为什么这章突然变回三天前"就无从回答。
///
/// ## 为什么失败必须整体报出来
///
/// 回滚中途失败时，前面几个文件已经还原、后面几个没有。这时候回一个「成功」是
/// 最坏的结果——用户以为都退回去了。所以逐条汇报，并明确列出失败项。
pub struct UndoLastTool;

impl crate::mcp_server::registry::McpTool for UndoLastTool {
    fn name(&self) -> &'static str {
        "undo_last"
    }

    fn description(&self) -> &'static str {
        "Roll back the most recent N direct writes (newest first) using their snapshots. Requires full scope. Rollback only changes a file that still matches the audited write. Each verified rollback is recorded in the audit log. A failed step blocks older rollbacks of the same file and makes the call report a partial failure."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "n": { "type": "integer", "minimum": 1, "maximum": 20, "description": "How many of the most recent direct writes to roll back (default 1)" }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Full
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let n = match args.get("n") {
                None | Some(Value::Null) => 1usize,
                Some(value) => {
                    let raw = value.as_u64().ok_or_else(|| {
                        ToolError::invalid_params("undo_last: `n` must be a positive integer")
                    })?;
                    if raw == 0 || raw > 20 {
                        return Err(ToolError::invalid_params(
                            "undo_last: `n` must be between 1 and 20",
                        ));
                    }
                    raw as usize
                }
            };

            let project_path = ctx.project_path().await?;
            tokio::task::spawn_blocking(move || undo_direct_writes(&project_path, n))
                .await
                .map_err(|e| ToolError::internal(format!("undo_last 后台任务异常: {e}")))?
        })
    }
}

#[cfg(test)]
mod direct_write_ratchet_tests {
    use super::*;
    use crate::mcp_server::registry::McpTool;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempProj(PathBuf);

    impl TempProj {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("nb-mcp-dw-{tag}-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join(".novel").join("chapters")).expect("mkdir proj");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempProj {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn direct_write_audit_io_hash_and_parser_cover_edge_branches() {
        let proj = TempProj::new("io");
        // 1) 未写审计前 read_direct_writes 报审计文件不存在
        let err_missing = read_direct_writes(proj.path()).expect_err("missing audit must fail");
        assert!(err_missing.message.contains("审计文件不存在"));

        // 2) file_hash: 缺失返回 None，存在返回 SHA-256，目录返回 Err
        let ch = proj.path().join(".novel").join("chapters").join("c1.md");
        assert_eq!(file_hash(&ch).expect("absent"), None);
        std::fs::write(&ch, "hello chapter").expect("write ch");
        let h1 = file_hash(&ch).expect("present").expect("some hash");
        assert_eq!(h1.len(), 64);
        assert!(file_hash(proj.path()).is_err());

        // 3) normalize_audit_hash
        assert_eq!(normalize_audit_hash("ABSENT"), None);
        assert_eq!(normalize_audit_hash("AbCd"), Some("abcd".to_string()));

        // 4) open_audit_log + append_audit_line 写入多类审计行并由 parse_direct_write_audit_events 解析
        let (mut f, audit_path) = open_audit_log(proj.path()).expect("open audit");
        let rec = DirectWriteAudit {
            ts: "2026-12-17T00:00:00Z".into(),
            source: "external_agent",
            tool: "chapter.write",
            kind: "direct_write",
            path: ".novel/chapters/c1.md",
            before_hash: "absent".into(),
            after_hash: h1.clone(),
            snapshot_ref: Some("snap-1".into()),
        };
        append_audit_line(&mut f, &rec).expect("append audit");
        drop(f);

        let text = format!(
            "\nnot-json\n{{\"kind\":\"settings\"}}\n{}\n{{\"kind\":\"direct_write\",\"snapshot_ref\":\"snap-bad\"}}\n{{\"kind\":\"undo\",\"snapshot_ref\":\"snap-bad-undo\"}}\n",
            std::fs::read_to_string(&audit_path).expect("read audit").trim()
        );
        let (events, committed_dw, committed_undo) = parse_direct_write_audit_events(&text);
        assert_eq!(events.len(), 3);
        assert!(committed_dw.contains("snap-1"));
        assert!(committed_dw.contains("snap-bad"));
        assert!(committed_undo.contains("snap-bad-undo"));

        // 5) UndoLastTool 元数据
        assert_eq!(UndoLastTool.name(), "undo_last");
        assert!(!UndoLastTool.description().is_empty());
        assert_eq!(
            UndoLastTool.required_scope(),
            crate::mcp_server::session::SessionScope::Full
        );
        assert_eq!(UndoLastTool.input_schema()["type"], "object");
    }

    #[test]
    fn read_direct_writes_reconciles_dangling_direct_write_and_undo_intents() {
        let proj = TempProj::new("reconcile");
        let ch_abs = proj.path().join("QM").join("chapters").join("ch-01.md");
        std::fs::create_dir_all(ch_abs.parent().unwrap()).expect("mkdir QM/chapters");
        std::fs::write(&ch_abs, "v1-content").expect("write v1");
        let ch_rel = ch_abs.to_string_lossy().to_string();
        let h_v1 = file_hash(&ch_abs).unwrap().unwrap();
        let h_v2 = crate::mcp_server::writes::sha256_hex(b"v2-content");
        let h_v3 = crate::mcp_server::writes::sha256_hex(b"v3-content");

        // 场景 A：悬挂 direct_write_intent 且磁盘已是 v2（应恢复进可撤销队列），
        // 叠加一条磁盘仍停留在旧值的未落地 intent（应忽略），
        // 叠加一条悬挂 undo_intent 把 v3 退回 v2 且磁盘已为 v2（应从撤销栈摘除 snap-v3）。
        std::fs::write(&ch_abs, "v2-content").expect("write v2");
        let (_, audit_path) = open_audit_log(proj.path()).expect("open audit");
        let lines = [
            json!({
                "ts": "2026-12-17T00:00:01Z",
                "source": "external_agent",
                "tool": "chapter.write",
                "kind": "direct_write_intent",
                "path": ch_rel,
                "before_hash": h_v1,
                "after_hash": h_v2,
                "snapshot_ref": "snap-v2"
            }),
            json!({
                "ts": "2026-12-17T00:00:02Z",
                "source": "external_agent",
                "tool": "chapter.write",
                "kind": "direct_write_intent",
                "path": ch_rel,
                "before_hash": h_v2,
                "after_hash": "deadbeef",
                "snapshot_ref": "snap-uncommitted"
            }),
            json!({
                "ts": "2026-12-17T00:00:03Z",
                "source": "external_agent",
                "tool": "chapter.write",
                "kind": "direct_write",
                "path": ch_rel,
                "before_hash": h_v2,
                "after_hash": h_v3,
                "snapshot_ref": "snap-v3"
            }),
            json!({
                "ts": "2026-12-17T00:00:04Z",
                "source": "external_agent",
                "tool": "undo_last",
                "kind": "undo_intent",
                "path": ch_rel,
                "before_hash": h_v3,
                "after_hash": h_v2,
                "snapshot_ref": "snap-v3"
            }),
        ]
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n");
        std::fs::write(&audit_path, format!("{lines}\n")).expect("write audit log");

        let pending = read_direct_writes(proj.path()).expect("reconcile ok");
        let refs: Vec<String> = pending
            .iter()
            .filter_map(|p| p.identity.as_ref().ok().map(|id| id.snapshot_ref.clone()))
            .collect();
        assert_eq!(refs, vec!["snap-v2".to_string()]);
    }

    #[test]
    fn open_audit_log_fails_closed_when_audit_dir_is_blocked_by_file() {
        let proj = TempProj::new("blocked");
        let blocker = proj.path().join(".novel").join("audit");
        std::fs::write(&blocker, b"file-blocks-dir").expect("write blocker");
        let err = open_audit_log(proj.path()).expect_err("blocked audit dir must fail");
        assert!(!err.message.is_empty());

        // 审计目标路径是目录时 read_direct_writes 也必须 fail-closed 报错
        let proj2 = TempProj::new("audit-is-dir");
        let audit_as_dir = proj2
            .path()
            .join(".novel")
            .join("audit")
            .join("external-writes.jsonl");
        std::fs::create_dir_all(&audit_as_dir).expect("mkdir audit file as dir");
        assert!(open_audit_log(proj2.path()).is_err());
        assert!(read_direct_writes(proj2.path()).is_err());
    }
}
