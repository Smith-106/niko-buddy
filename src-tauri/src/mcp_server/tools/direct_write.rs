use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;
use crate::mcp_server::ToolOptionCtxExt;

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
    #[cfg(windows)]
    {
        PathBuf::from(crate::commands::file_sync_watch::normalize_path_key(path))
    }
    #[cfg(not(windows))]
    {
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
        if let Some(target_refs) = match kind {
            AuditEventKind::DirectWrite => Some(&mut committed_direct_refs),
            AuditEventKind::Undo => Some(&mut committed_undo_refs),
            AuditEventKind::DirectWriteIntent | AuditEventKind::UndoIntent => None,
        } {
            if let Ok(ref id) = identity {
                target_refs.insert(id.snapshot_ref.clone());
            } else if let Some(reference) = value.get("snapshot_ref").and_then(|v| v.as_str()) {
                target_refs.insert(reference.to_string());
            }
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
    let recovered = if has_dangling_intent {
        reconcile_dangling_audit_intents(project, &events, &committed_direct_refs, &mut undone)
    } else {
        HashSet::new()
    };

    // 保持写入顺序，只留下已提交（或经磁盘哈希对账恢复）且还没被撤销的。
    Ok(events
        .into_iter()
        .enumerate()
        .filter_map(|(idx, ev)| {
            let keep = matches!(ev.kind, AuditEventKind::DirectWrite)
                || (matches!(ev.kind, AuditEventKind::DirectWriteIntent)
                    && recovered.contains(&idx));
            let not_undone = match &ev.identity {
                Ok(id) => !undone.contains(&id.snapshot_ref),
                Err(_) => true,
            };
            (keep && not_undone).then_some(PendingDirectWrite {
                entry: ev.entry,
                identity: ev.identity,
            })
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
    direct_write_with_audit_inner(project_path, tool, virtual_path, contents, &append)
}

type AuditAppendFn<'a> =
    &'a dyn Fn(&mut std::fs::File, &DirectWriteAudit<'_>) -> Result<(), String>;
type ReadbackHashFn<'a> = &'a dyn Fn(&Path) -> Result<Option<String>, String>;

fn direct_write_with_audit_inner(
    project_path: &str,
    tool: &'static str,
    virtual_path: &str,
    contents: &str,
    append: AuditAppendFn<'_>,
) -> Result<Value, ToolError> {
    direct_write_with_audit_and_readback_inner(
        project_path,
        tool,
        virtual_path,
        contents,
        append,
        &file_hash,
    )
}

fn direct_write_with_audit_and_readback_inner(
    project_path: &str,
    tool: &'static str,
    virtual_path: &str,
    contents: &str,
    append: AuditAppendFn<'_>,
    readback_hash: ReadbackHashFn<'_>,
) -> Result<Value, ToolError> {
    let _mutation = crate::commands::fs::lock_file_mutations().map_err(ToolError::internal)?;
    let project = crate::mcp_server::writes::canonical_project(Path::new(project_path))
        .map_err(ToolError::internal)?;
    let mapped = crate::commands::fs::resolve_project_storage_path(virtual_path)
        .ctx_fmt(format_args!("目标路径不合法（{virtual_path}）"))
        .map_err(ToolError::internal)?;
    let physical =
        crate::mcp_server::writes::resolve_external_truth_target(&project, Path::new(&mapped))
            .map_err(ToolError::permission)?;

    let (mut audit_file, audit_path) = open_audit_log(&project)?;
    let snapshot = match crate::mcp_server::writes::create_snapshot(&project, &physical) {
        Ok(s) => s,
        Err(e) => {
            return Err(ToolError::internal(format!(
                "{e}；为安全起见本次写入未执行"
            )));
        }
    };
    // 复用 create_snapshot 在持有 FILE_MUTATION_LOCK 期间算出的写前哈希，避免重复整文件读取。
    let before = snapshot.existed.then_some(snapshot.hash);
    let parent = physical
        .parent()
        .ok_or_msg("直写目标没有父目录")
        .map_err(ToolError::internal)?;
    std::fs::create_dir_all(parent)
        .ctx("无法创建直写目标父目录")
        .map_err(ToolError::internal)?;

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
        .ctx("写入意图未能同步到审计，未执行目标写入")
        .map_err(ToolError::internal)?;
    crate::commands::fs::write_atomic_physical_bytes(&physical, bytes)
        .ctx("写入失败（目标未改动）")
        .map_err(ToolError::internal)?;
    let readback = readback_hash(&physical);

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
    let after = readback
        .ctx("写入已审计，但无法回读校验")
        .map_err(ToolError::internal)?;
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

fn call_direct_write_tool<'a>(
    ctx: &'a ToolContext,
    args: &'a Value,
    tool: &'static str,
    kind: &'static str,
    arg_key: &'static str,
    missing_path_msg: &'static str,
    join_err_prefix: &'static str,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move {
        let name = require_str(args, tool, arg_key)?;
        let content = require_str(args, tool, "content")?.to_string();
        let resolved = ctx
            .bridge_query(StateQuery::new("formal-path").with_params(json!({
                "kind": kind,
                "name": name,
            })))
            .await?;
        let path = resolved
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_msg(missing_path_msg)
            .map_err(ToolError::internal)?
            .to_string();
        let project_path = resolve_direct_write_project_path(ctx, &resolved).await?;
        tokio::task::spawn_blocking(move || direct_write(&project_path, tool, &path, &content))
            .await
            .ctx(join_err_prefix)
            .map_err(ToolError::internal)?
    })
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
                "chapterName": { "type": "string", "description": "Chapter name; becomes <project>/QM/chapters/<chapterName>.md (legacy wiki/chapters/ supported)" },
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
        call_direct_write_tool(
            ctx,
            args,
            "chapter.write_direct",
            "chapter",
            "chapterName",
            "状态桥没有返回正式章节路径",
            "chapter.write_direct 后台任务异常",
        )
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
                "name": { "type": "string", "description": "Memory entry name; becomes <project>/QM/memory/<name>.md (legacy wiki/memory/ supported)" },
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
        call_direct_write_tool(
            ctx,
            args,
            "memory.write",
            "memory",
            "name",
            "状态桥没有返回正式记忆路径",
            "memory.write 后台任务异常",
        )
    }
}

pub(super) fn undo_direct_writes(project_path: &str, n: usize) -> Result<Value, ToolError> {
    undo_direct_writes_with_audit(project_path, n, append_audit_line)
}

pub(super) fn undo_direct_writes_with_audit(
    project_path: &str,
    n: usize,
    append: impl Fn(&mut std::fs::File, &DirectWriteAudit<'_>) -> Result<(), String>,
) -> Result<Value, ToolError> {
    undo_direct_writes_with_audit_inner(project_path, n, &append)
}

fn undo_direct_writes_with_audit_inner(
    project_path: &str,
    n: usize,
    append: AuditAppendFn<'_>,
) -> Result<Value, ToolError> {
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

    // 从最新往回退：只要该实际路径的一步失败，就不能跳过它去退更老的写入。
    for pending in writes.iter().rev().take(n) {
        let target = pending
            .identity
            .as_ref()
            .ok()
            .map(|identity| identity.path.as_str())
            .or_else(|| pending.entry.get("path").and_then(Value::as_str))
            .unwrap_or_default();
        let raw_key = audit_path_key(Path::new(target));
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
            let key = audit_path_key(&physical);
            if failed_paths.contains(&key) {
                return Err(skipped.into());
            }
            resolved_key = Some(key);
            let identity = pending
                .identity
                .as_ref()
                .ctx("审计条目缺少或含有歧义的必填字段，无法回滚")?;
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
            append(&mut audit_file, &intent).ctx("回滚意图未能同步到审计，未执行还原")?;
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
            if let Err(e) = append(&mut audit_file, &record) {
                return Err(format!("已还原但审计落盘失败: {e}；回滚意图和快照已保留"));
            }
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
                    let raw = value
                        .as_u64()
                        .ok_or_invalid("undo_last: `n` must be a positive integer")?;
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
                .ctx("undo_last 后台任务异常")
                .map_err(ToolError::internal)?
        })
    }
}

#[cfg(test)]
#[path = "direct_write_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "direct_write_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "direct_write_w3c5_tests.rs"]
mod w3c5_tests;
