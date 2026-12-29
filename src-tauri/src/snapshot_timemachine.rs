//! 快照时间机器：只读时间线枚举 + 两点前后对照 + 原子恢复。
//!
//! 只消费既有的 `.novel/snapshots/` 与 `.novel/` 状态文件，**不新建任何历史存储**（C1）。
//! 恢复走 TASK-001 的确认门（`gate_authorize`，op = `restoreSnapshot`），
//! 落盘方式为「同目录 `.tmp` + `fs::rename` 覆盖」，任一 rename 失败即逆序还原。

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::err_ctx::{lock_recover, OptionCtxExt, ResultCtxExt};

/// 既有快照目录；本模块只读枚举它。
pub const SNAPSHOT_DIR: &str = ".novel/snapshots";
/// 状态真源。
pub const STATUS_FILE: &str = ".novel/status.json";
/// 投影状态账本；恢复范围必须包含它。
pub const PROJECTION_STATUS_FILE: &str = ".novel/projection-status.json";
/// 原子落盘用的临时后缀。
pub const TMP_SUFFIX: &str = ".tmp";
/// 回滚用的备份后缀。
pub const BACKUP_SUFFIX: &str = ".bak.tmp";
/// 时间线分页大小（卡片要求 100~200+ 条链可翻页）。
pub const PAGE_SIZE: usize = 50;

/// 世界状态与域容器恢复白名单。第一列是逻辑状态名，第二列是候选文件名。
///
/// Phase 3 Wave 3C：9 个 store-backed 投影物理归并为 4 个域容器（`characters-store.json` /
/// `plot-store.json` / `ledgers-store.json` / `summaries-store.json`），全部纳入快照 diff
/// 与原子恢复白名单；同时保留旧独立文件候选，确保历史旧备份无损恢复。
/// 本项目里 entities / relations / events / timeline / worldbuilding 由 canon 管理，
/// `.novel/` 下通常没有对应 JSON，解析为空时自动跳过（不发明状态文件）。
pub const WORLD_STATE_FILES: [(&str, &[&str]); 9] = [
    ("entities", &["entities.json"]),
    ("relations", &["relations.json"]),
    ("events", &["events.json"]),
    ("timeline", &["timeline.json"]),
    ("worldbuilding", &["worldbuilding.json"]),
    (
        "characters",
        &[
            "characters-store.json",
            "characters.json",
            "character-states.json",
            "cognition-state.json",
            "encounter-matrix.json",
        ],
    ),
    (
        "foreshadowing",
        &[
            "plot-store.json",
            "foreshadowing.json",
            "foreshadowing-tracker.json",
            "subplot-board.json",
        ],
    ),
    (
        "ledgers",
        &[
            "ledgers-store.json",
            "emotional-arcs.json",
            "resource-ledger.json",
            "particle-ledger.json",
        ],
    ),
    (
        "summaries",
        &["summaries-store.json", "chapter-summaries.json"],
    ),
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnapshotMeta {
    pub id: String,
    /// 目录 mtime（毫秒）；无 mtime 时为 0。
    pub ts_ms: u64,
    /// 从目录名解析出的章节跨度；解析不出为 None。
    pub chapter_span: Option<String>,
    pub file_count: usize,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotChain {
    pub points: Vec<SnapshotMeta>,
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    pub page_size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FieldDiff {
    pub path: String,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateDiff {
    pub state: String,
    pub before_hash: String,
    pub after_hash: String,
    pub changed: Vec<FieldDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotDiff {
    pub snapshot_id: String,
    pub status_diff: Vec<FieldDiff>,
    pub world_state_diffs: Vec<StateDiff>,
    pub projection_status_diff: Vec<FieldDiff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CanonVerifyOutcome {
    pub verified: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreOutcome {
    pub snapshot_id: String,
    /// 实际被覆盖的既有文件（相对项目根）。
    pub restored: Vec<String>,
    /// 是否走了逆序还原分支。
    pub rolled_back: bool,
    pub gate_decision: String,
    pub verify: Option<CanonVerifyOutcome>,
    pub message: String,
}

fn abs(root: &Path, rel: &str) -> PathBuf {
    root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
}

fn snapshot_root(root: &Path) -> PathBuf {
    abs(root, SNAPSHOT_DIR)
}

/// 预览签发的一次性恢复挑战令牌 TTL（300 秒）。
const RESTORE_CHALLENGE_TTL_MS: u64 = 300_000;
/// 进程内恢复挑战表容量上限；超限时淘汰最早过期的条目。
const MAX_RESTORE_CHALLENGES: usize = 64;
/// 目录遍历最大深度与条目数上限（防符号链接环路/深层目录炸弹）。
const MAX_TRAVERSAL_DEPTH: usize = 64;
const MAX_TRAVERSAL_ENTRIES: usize = 50_000;

struct RestoreChallenge {
    canonical_root: PathBuf,
    snapshot_id: String,
    expires_at_ms: u64,
}

static RESTORE_CHALLENGES: OnceLock<Mutex<BTreeMap<String, RestoreChallenge>>> = OnceLock::new();

fn restore_challenges() -> &'static Mutex<BTreeMap<String, RestoreChallenge>> {
    RESTORE_CHALLENGES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn issue_restore_challenge(canonical_root: &Path, snapshot_id: &str) -> String {
    let now = now_epoch_ms();
    let token = uuid::Uuid::new_v4().to_string();
    let mut map = lock_recover(restore_challenges());
    map.retain(|_, c| c.expires_at_ms > now);
    while map.len() >= MAX_RESTORE_CHALLENGES {
        let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, c)| c.expires_at_ms)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest_key);
    }
    map.insert(
        token.clone(),
        RestoreChallenge {
            canonical_root: canonical_root.to_path_buf(),
            snapshot_id: snapshot_id.to_string(),
            expires_at_ms: now.saturating_add(RESTORE_CHALLENGE_TTL_MS),
        },
    );
    token
}

fn consume_restore_challenge(canonical_root: &Path, snapshot_id: &str, token: &str) -> bool {
    let now = now_epoch_ms();
    let mut map = lock_recover(restore_challenges());
    map.retain(|_, c| c.expires_at_ms > now);
    let matches = map.get(token).is_some_and(|c| {
        c.canonical_root == canonical_root && c.snapshot_id == snapshot_id && c.expires_at_ms > now
    });
    if matches {
        map.remove(token);
        true
    } else {
        false
    }
}

/// 严格解析并锚定快照目录：单段白名单 + 祖先与目标无符号链接/重解析点 + 规范路径落在快照根内。
fn resolve_safe_snapshot_dir(root: &Path, snapshot_id: &str) -> Result<(PathBuf, PathBuf), String> {
    crate::agent_gate_policy::validate_safe_single_segment(snapshot_id, "snapshot_id")?;
    let snap_root = snapshot_root(root);
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, &snap_root)?;
    let canonical_root = match std::fs::canonicalize(root) {
        Ok(p) => p,
        Err(e) => {
            return Err(format!(
                "failed to resolve project root '{}': {e}",
                root.display()
            ));
        }
    };
    let canonical_snap_root = match std::fs::canonicalize(&snap_root) {
        Ok(p) => p,
        Err(_) => return Err(format!("unknown snapshot: {snapshot_id}")),
    };
    if !canonical_snap_root.starts_with(&canonical_root) {
        return Err(format!(
            "snapshot root escapes project root: {}",
            snap_root.display()
        ));
    }
    let snap = canonical_snap_root.join(snapshot_id);
    let meta = match std::fs::symlink_metadata(&snap) {
        Ok(m) => m,
        Err(_) => return Err(format!("unknown snapshot: {snapshot_id}")),
    };
    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "snapshot symlink or reparse point rejected: {snapshot_id}"
        ));
    }
    if !meta.is_dir() {
        return Err(format!("unknown snapshot: {snapshot_id}"));
    }
    let canonical_snap = match std::fs::canonicalize(&snap) {
        Ok(p) => p,
        Err(e) => {
            return Err(format!("failed to resolve snapshot '{snapshot_id}': {e}"));
        }
    };
    if !canonical_snap.starts_with(&canonical_snap_root) || canonical_snap == canonical_snap_root {
        return Err(format!("snapshot escapes snapshot root: {snapshot_id}"));
    }
    Ok((canonical_root, canonical_snap))
}

fn is_safe_regular_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) && meta.is_file()
}

fn cmp_snapshot_meta_desc(a: &SnapshotMeta, b: &SnapshotMeta) -> std::cmp::Ordering {
    b.ts_ms.cmp(&a.ts_ms).then_with(|| a.id.cmp(&b.id))
}

/// 时间线枚举；分页默认 `PAGE_SIZE`。不跟随任何符号链接或重解析点。
fn do_list_chain(root: &Path, offset: usize, limit: usize) -> SnapshotChain {
    let dir = snapshot_root(root);
    let mut points: Vec<SnapshotMeta> = Vec::new();
    if crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, &dir).is_ok() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else {
                    continue;
                };
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                    || !meta.is_dir()
                {
                    continue;
                }
                let Some(id) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
                    continue;
                };
                if crate::agent_gate_policy::validate_safe_single_segment(&id, "snapshot_id")
                    .is_err()
                {
                    continue;
                }
                let (file_count, size_bytes) = measure(&path);
                points.push(SnapshotMeta {
                    id: id.clone(),
                    ts_ms: mtime_ms(&path),
                    chapter_span: chapter_span_from_id(&id),
                    file_count,
                    size_bytes,
                });
            }
        }
    }
    // 新的在前，链式阅读顺序稳定。
    points.sort_by(cmp_snapshot_meta_desc);

    let limit = if limit == 0 { PAGE_SIZE } else { limit };
    let total = points.len();
    let page = points.into_iter().skip(offset).take(limit).collect();
    SnapshotChain {
        points: page,
        total,
        offset,
        limit,
        page_size: PAGE_SIZE,
    }
}

fn measure(dir: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut bytes = 0u64;
    let mut visited = 0usize;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        if depth >= MAX_TRAVERSAL_DEPTH || visited >= MAX_TRAVERSAL_ENTRIES {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&d) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= MAX_TRAVERSAL_ENTRIES {
                break;
            }
            visited += 1;
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push((p, depth + 1));
            } else if meta.is_file() {
                count += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    (count, bytes)
}

fn mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 只从目录名里识别章节跨度，不做任何猜造。
fn chapter_span_from_id(id: &str) -> Option<String> {
    let digits: Vec<&str> = id
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .collect();
    if digits.is_empty() {
        return None;
    }
    if digits.len() >= 2 {
        Some(format!("{}-{}", digits[0], digits[1]))
    } else {
        Some(digits[0].to_string())
    }
}

fn flatten(value: &Value, prefix: &str, out: &mut BTreeMap<String, String>) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let next = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{}.{}", prefix, k)
                };
                flatten(v, &next, out);
            }
        }
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                let next = format!("{}[{}]", prefix, i);
                flatten(v, &next, out);
            }
        }
        other => {
            out.insert(prefix.to_string(), other.to_string());
        }
    }
}

fn parse_snapshot_json_str(label: &str, raw: &str) -> Result<BTreeMap<String, String>, String> {
    let value = serde_json::from_str::<Value>(raw)
        .map_err(|e| format!("corrupt snapshot json '{label}': {e}"))?;
    let mut out = BTreeMap::new();
    flatten(&value, "", &mut out);
    Ok(out)
}

fn try_read_snapshot_json(path: &Path) -> Result<Option<BTreeMap<String, String>>, String> {
    if !is_safe_regular_file(path) {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("read snapshot json '{}' failed: {e}", path.display()))?;
    parse_snapshot_json_str(&path.display().to_string(), &raw).map(Some)
}

fn read_active_state_or_mark_corrupt(
    path: &Path,
    label: &str,
    corrupt: &mut bool,
) -> Option<BTreeMap<String, String>> {
    let res = match std::fs::symlink_metadata(path) {
        Ok(m) if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&m) && m.is_file() => {
            std::fs::read_to_string(path)
                .map_err(|e| format!("read '{label}' failed: {e}"))
                .and_then(|raw| parse_snapshot_json_str(label, &raw))
        }
        Ok(_) => Err(format!("non-regular active {label}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(BTreeMap::new()),
        Err(e) => Err(format!("inspect active {label} failed: {e}")),
    };
    res.map_err(|err| {
        log::warn!("[snapshot_timemachine] preview rejected active {label}: {err}");
        *corrupt = true;
    })
    .ok()
}

fn read_preview_or_mark_corrupt(
    snap: &Path,
    fallback: &BTreeMap<String, Vec<u8>>,
    file_name: &str,
    label: &str,
    corrupt: &mut bool,
) -> Option<BTreeMap<String, String>> {
    read_preview_state_map(snap, fallback, file_name)
        .map(|m| m.unwrap_or_default())
        .map_err(|err| {
            log::warn!("[snapshot_timemachine] preview rejected corrupt snapshot {label}: {err}");
            *corrupt = true;
        })
        .ok()
}

fn diff_maps(
    before: &BTreeMap<String, String>,
    after: &BTreeMap<String, String>,
) -> Vec<FieldDiff> {
    let mut keys: Vec<&String> = before.keys().chain(after.keys()).collect();
    keys.sort();
    keys.dedup();
    let mut out = Vec::new();
    for k in keys {
        let b = before.get(k).cloned().unwrap_or_default();
        let a = after.get(k).cloned().unwrap_or_default();
        if b != a {
            out.push(FieldDiff {
                path: k.clone(),
                before: b,
                after: a,
            });
        }
    }
    out
}

fn hash_map(map: &BTreeMap<String, String>) -> String {
    let mut acc: u64 = 0xcbf2_9ce4_8422_2325;
    for (k, v) in map {
        for byte in k.as_bytes().iter().chain(v.as_bytes()) {
            acc ^= *byte as u64;
            acc = acc.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    format!("{:016x}", acc)
}

/// 某个世界状态在给定根下的实际文件（候选里第一个存在的普通非符号链接文件）。
fn world_state_path(root: &Path, candidates: &[&str]) -> Option<PathBuf> {
    candidates
        .iter()
        .map(|name| abs(root, &format!(".novel/{}", name)))
        .find(|p| is_safe_regular_file(p))
}

fn read_preview_state_map(
    snap: &Path,
    fallback: &BTreeMap<String, Vec<u8>>,
    file_name: &str,
) -> Result<Option<BTreeMap<String, String>>, String> {
    if let Some(map) = try_read_snapshot_json(&snap.join(file_name))? {
        return Ok(Some(map));
    }
    let Some(bytes) = fallback.get(file_name) else {
        return Ok(None);
    };
    let raw = std::str::from_utf8(bytes)
        .map_err(|e| format!("read snapshot json '{file_name}' failed: {e}"))?;
    parse_snapshot_json_str(file_name, raw).map(Some)
}

/// 两点前后对照：快照点 = before，当前状态 = after。
/// 合法快照会签发单次有效、绑定 `(canonical_root, snapshot_id)` 的 UUID 恢复挑战令牌。
/// 若为历史拉回、仅含 `manifest.json` + `blocks/` 的 `remote-*` 旧快照，透明安全解包 ZIP 兜底预览。
fn do_preview_point(root: &Path, snapshot_id: &str) -> SnapshotDiff {
    let Ok((canonical_root, snap)) = resolve_safe_snapshot_dir(root, snapshot_id) else {
        return SnapshotDiff {
            snapshot_id: snapshot_id.to_string(),
            status_diff: Vec::new(),
            world_state_diffs: Vec::new(),
            projection_status_diff: Vec::new(),
            confirm_token: None,
        };
    };

    let mut snapshot_corrupt = false;
    let fallback_states = if !restore_targets(&canonical_root, &snap).is_empty() {
        BTreeMap::new()
    } else {
        match crate::commands::sync_target::sync_target_retry::extract_state_files_from_remote_snapshot_dir(&snap) {
            Ok(map) => map,
            Err(err) => {
                log::warn!(
                    "[snapshot_timemachine] preview rejected corrupt remote snapshot archive: {err}"
                );
                snapshot_corrupt = true;
                BTreeMap::new()
            }
        }
    };

    let snap_status = read_preview_or_mark_corrupt(&snap, &fallback_states, "status.json", "status", &mut snapshot_corrupt).unwrap_or_default();
    let live_status = read_active_state_or_mark_corrupt(&abs(&canonical_root, STATUS_FILE), "status.json", &mut snapshot_corrupt).unwrap_or_default();
    let status_diff = diff_maps(&snap_status, &live_status);

    let snap_proj = read_preview_or_mark_corrupt(&snap, &fallback_states, "projection-status.json", "projection-status", &mut snapshot_corrupt).unwrap_or_default();
    let live_proj = read_active_state_or_mark_corrupt(&abs(&canonical_root, PROJECTION_STATUS_FILE), "projection-status.json", &mut snapshot_corrupt).unwrap_or_default();
    let projection_status_diff = diff_maps(&snap_proj, &live_proj);

    let mut world_state_diffs = Vec::new();
    for (state, candidates) in WORLD_STATE_FILES.iter() {
        let Some(name) = candidates.iter().copied().find(|n| is_safe_regular_file(&snap.join(n)) || fallback_states.contains_key(*n)) else { continue; };
        let Some(before) = read_preview_or_mark_corrupt(&snap, &fallback_states, name, state, &mut snapshot_corrupt) else { continue; };
        let Some(lf) = world_state_path(&canonical_root, candidates) else { continue; };
        let Some(after) = read_active_state_or_mark_corrupt(&lf, state, &mut snapshot_corrupt) else { continue; };
        world_state_diffs.push(StateDiff {
            state: (*state).to_string(),
            before_hash: hash_map(&before),
            after_hash: hash_map(&after),
            changed: diff_maps(&before, &after),
        });
    }

    let confirm_token = if snapshot_corrupt {
        None
    } else {
        Some(issue_restore_challenge(&canonical_root, snapshot_id))
    };

    SnapshotDiff {
        snapshot_id: snapshot_id.to_string(),
        status_diff,
        world_state_diffs,
        projection_status_diff,
        confirm_token,
    }
}

/// 恢复覆盖的目标清单：状态真源 + 存在着的世界状态文件 + 投影状态账本（跳过符号链接）。
fn restore_targets(root: &Path, snap: &Path) -> Vec<(PathBuf, PathBuf)> {
    let mut out: Vec<(PathBuf, PathBuf)> = Vec::new();
    let status_name = STATUS_FILE.rsplit('/').next().unwrap_or("status.json");
    if is_safe_regular_file(&snap.join(status_name)) {
        out.push((snap.join(status_name), abs(root, STATUS_FILE)));
    }
    let projection_name = PROJECTION_STATUS_FILE
        .rsplit('/')
        .next()
        .unwrap_or("projection-status.json");
    if is_safe_regular_file(&snap.join(projection_name)) {
        out.push((
            snap.join(projection_name),
            abs(root, PROJECTION_STATUS_FILE),
        ));
    }
    for (_, candidates) in WORLD_STATE_FILES.iter() {
        for name in candidates.iter() {
            let source = snap.join(name);
            if is_safe_regular_file(&source) {
                let target = abs(root, &format!(".novel/{}", name));
                out.push((source, target));
            }
        }
    }
    out
}

fn write_unique_file_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    crate::commands::file_sync::mark_app_write_path(path);
    let res = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    res
}

fn format_restore_abort_error(
    target: &Path,
    reason: &str,
    rollback_failures: &[String],
    elapsed_ms: u128,
) -> String {
    if rollback_failures.is_empty() {
        log::warn!(
            "[snapshot_timemachine] restore aborted at {} (rolled back cleanly in {}ms): {}",
            target.display(),
            elapsed_ms,
            reason
        );
        format!(
            "restore aborted at {}: {} (rolled back)",
            target.to_string_lossy(),
            reason
        )
    } else {
        log::error!(
            "[snapshot_timemachine] restore aborted at {} with partial rollback failure ({} backups preserved): {}; rollback_errors={:?}",
            target.display(),
            rollback_failures.len(),
            reason,
            rollback_failures
        );
        format!(
            "restore aborted at {}: {} (partial rollback failed: {}; .bak preserved)",
            target.to_string_lossy(),
            reason,
            rollback_failures.join("; ")
        )
    }
}

/// 原子恢复：持有 `FILE_MUTATION_LOCK`（T4 → T5），仅消费后端签发挑战时按 `GateActor::User` 放行，
/// 未命中 challenge 绝不伪造 `GateActor::User`，改以 `GateActor::Agent` 过确认门；
/// 落盘采用同目录唯一临时文件 + `sync_all` + `fs::rename`，任一失败即逆序还原。
fn do_restore_atomic(
    root: &Path,
    snapshot_id: &str,
    confirm_token: &str,
) -> Result<RestoreOutcome, String> {
    if confirm_token.trim().is_empty() {
        return Err("restore requires an explicit confirmation token".to_string());
    }
    let (canonical_root, snap) = resolve_safe_snapshot_dir(root, snapshot_id)?;

    // 全局锁序：先取 T4 FILE_MUTATION_LOCK，再进入 T5（RESTORE_CHALLENGES / GATE）。
    let _mutation = crate::commands::fs::lock_file_mutations()?;

    let actor = if consume_restore_challenge(&canonical_root, snapshot_id, confirm_token.trim()) {
        crate::agent_gate::GateActor::User
    } else {
        crate::agent_gate::GateActor::Agent
    };
    let gate = crate::agent_gate::gate_authorize(
        "restoreSnapshot",
        &abs(&canonical_root, STATUS_FILE).to_string_lossy(),
        actor,
    );
    if !gate.may_proceed() {
        return Err(crate::agent_gate::gate_error(&gate));
    }

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(
        &canonical_root,
        &abs(&canonical_root, ".novel"),
    )?;

    let targets = restore_targets(&canonical_root, &snap);
    let fallback_targets = if targets.is_empty() {
        match crate::commands::sync_target::sync_target_retry::extract_state_files_from_remote_snapshot_dir(&snap) {
            Ok(extracted) => {
                crate::commands::sync_target::sync_target_retry::map_remote_snapshot_restore_targets(
                    &canonical_root,
                    &extracted,
                )
            }
            Err(err) => {
                return Err(format!(
                    "refusing to restore corrupt snapshot {}: {}",
                    snapshot_id, err
                ));
            }
        }
    } else {
        Vec::new()
    };
    if targets.is_empty() && fallback_targets.is_empty() {
        return Err(format!(
            "snapshot {} contains no restorable state file",
            snapshot_id
        ));
    }
    for (source, _) in &targets {
        if let Err(err) = try_read_snapshot_json(source) {
            return Err(format!(
                "refusing to restore corrupt snapshot {}: {}",
                snapshot_id, err
            ));
        }
    }

    static SNAP_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let pid = std::process::id();
    let started = std::time::Instant::now();
    log::info!(
        "[snapshot_timemachine] restore start: snapshot_id={}, targets={}",
        snapshot_id,
        if targets.is_empty() {
            fallback_targets.len()
        } else {
            targets.len()
        }
    );
    let mut tracker = AtomicRestoreTracker::default();
    let abort_restore = |tracker: &AtomicRestoreTracker, target: &Path, reason: &str| {
        let rollback_failures = tracker.rollback();
        format_restore_abort_error(
            target,
            reason,
            &rollback_failures,
            started.elapsed().as_millis(),
        )
    };

    for (source, target) in &targets {
        if let Err(reason) =
            tracker.apply_target(&canonical_root, source, target, pid, &SNAP_TMP_SEQ)
        {
            return Err(abort_restore(&tracker, target, &reason));
        }
    }
    for (bytes, target) in &fallback_targets {
        if let Err(reason) =
            tracker.apply_target_bytes(&canonical_root, bytes, target, pid, &SNAP_TMP_SEQ)
        {
            return Err(abort_restore(&tracker, target, &reason));
        }
    }

    tracker.cleanup_staging();
    log::info!(
        "[snapshot_timemachine] restore complete: snapshot_id={}, restored={}, elapsed_ms={}",
        snapshot_id,
        tracker.restored.len(),
        started.elapsed().as_millis()
    );

    Ok(RestoreOutcome {
        snapshot_id: snapshot_id.to_string(),
        restored: tracker.restored,
        rolled_back: false,
        gate_decision: gate.decision.as_str().to_string(),
        verify: None,
        message: "restored atomically".to_string(),
    })
}

#[derive(Default)]
struct AtomicRestoreTracker {
    restored: Vec<String>,
    staged: Vec<(PathBuf, PathBuf)>,
    created_targets: Vec<PathBuf>,
    created_tmps: Vec<PathBuf>,
}

enum RestorePayload<'a> {
    File(&'a Path),
    Bytes(&'a [u8]),
}

impl AtomicRestoreTracker {
    fn apply_target(
        &mut self,
        canonical_root: &Path,
        source: &Path,
        target: &Path,
        pid: u32,
        tmp_seq: &AtomicU64,
    ) -> Result<(), String> {
        self.apply_target_payload(
            canonical_root,
            RestorePayload::File(source),
            target,
            pid,
            tmp_seq,
        )
    }

    fn apply_target_bytes(
        &mut self,
        canonical_root: &Path,
        bytes: &[u8],
        target: &Path,
        pid: u32,
        tmp_seq: &AtomicU64,
    ) -> Result<(), String> {
        self.apply_target_payload(
            canonical_root,
            RestorePayload::Bytes(bytes),
            target,
            pid,
            tmp_seq,
        )
    }

    fn apply_target_payload(
        &mut self,
        canonical_root: &Path,
        source: RestorePayload<'_>,
        target: &Path,
        pid: u32,
        tmp_seq: &AtomicU64,
    ) -> Result<(), String> {
        let parent = target.parent().ok_or_msg("restore target has no parent")?;
        std::fs::create_dir_all(parent).ctx("create parent dir failed")?;
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_root, parent)?;

        let target_is_regular = match std::fs::symlink_metadata(target) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err("restore target is a symlink or reparse point".to_string());
                }
                meta.is_file()
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(format!("inspect target failed: {e}")),
        };

        let seq = tmp_seq.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(".nb-snap-{pid}-{seq}.tmp"));
        let backup = parent.join(format!(".nb-snap-{pid}-{seq}.bak"));

        let body = match source {
            RestorePayload::File(path) => std::fs::read(path).ctx("read snapshot file failed")?,
            RestorePayload::Bytes(bytes) => bytes.to_vec(),
        };
        let mut created_backup: Option<PathBuf> = None;
        if target_is_regular {
            let existing_bytes = std::fs::read(target).ctx("read existing target failed")?;
            if let Err(e) = write_unique_file_synced(&backup, &existing_bytes) {
                let _ = std::fs::remove_file(&backup);
                return Err(format!("backup failed: {e}"));
            }
            created_backup = Some(backup);
        }
        if let Err(e) = write_unique_file_synced(&tmp, &body) {
            let _ = std::fs::remove_file(&tmp);
            if let Some(bak) = &created_backup {
                let _ = std::fs::remove_file(bak);
            }
            return Err(format!("stage failed: {e}"));
        }
        self.created_tmps.push(tmp.clone());

        crate::commands::file_sync::mark_app_write_path(target);
        if let Err(e) = std::fs::rename(&tmp, target) {
            let _ = std::fs::remove_file(&tmp);
            if let Some(bak) = &created_backup {
                // 目标尚未被覆盖，清理本次未生效的临时备份，避免回滚对未改动的只读目标重复 rename。
                let _ = std::fs::remove_file(bak);
            }
            return Err(format!("rename failed: {e}"));
        }
        if let Some(bak) = created_backup {
            self.staged.push((target.to_path_buf(), bak));
        } else {
            self.created_targets.push(target.to_path_buf());
        }
        crate::commands::file_sync::mark_app_write_path(target);
        self.restored
            .push(match target.strip_prefix(canonical_root) {
                Ok(p) => p.to_string_lossy().replace('\\', "/"),
                Err(_) => target.to_string_lossy().to_string(),
            });
        Ok(())
    }

    fn rollback(&self) -> Vec<String> {
        // 逆序还原已覆盖的文件，并逆序清理此前不存在而本次新建的目标文件；
        // 任一文件还原失败时必须保留对应 `.bak` 备份并返回详细失败清单（严禁静默删除原件）。
        let mut failures: Vec<String> = Vec::new();
        let mut preserved_backups: std::collections::HashSet<PathBuf> =
            std::collections::HashSet::new();

        for (path, backup) in self.staged.iter().rev() {
            if !is_safe_regular_file(backup) {
                let msg = format!(
                    "backup missing or unsafe for {}: {}",
                    path.display(),
                    backup.display()
                );
                log::error!("[snapshot_timemachine] rollback error: {msg}");
                failures.push(msg);
                continue;
            }
            crate::commands::file_sync::mark_app_write_path(path);
            match std::fs::rename(backup, path) {
                Ok(()) => {
                    crate::commands::file_sync::mark_app_write_path(path);
                }
                Err(e) => {
                    crate::commands::file_sync::mark_app_write_path(path);
                    log::error!(
                        "[snapshot_timemachine] rollback rename failed ({} -> {}): {e}; preserving backup",
                        backup.display(),
                        path.display()
                    );
                    preserved_backups.insert(backup.clone());
                    failures.push(format!(
                        "restore {} from {} failed: {e}",
                        path.display(),
                        backup.display()
                    ));
                }
            }
        }
        for path in self.created_targets.iter().rev() {
            crate::commands::file_sync::mark_app_write_path(path);
            if let Err(e) = std::fs::remove_file(path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    log::error!(
                        "[snapshot_timemachine] rollback remove created target failed ({}): {e}",
                        path.display()
                    );
                    failures.push(format!(
                        "remove created target {} failed: {e}",
                        path.display()
                    ));
                }
            }
            crate::commands::file_sync::mark_app_write_path(path);
        }
        self.cleanup_staging_preserving(&preserved_backups);
        failures
    }

    fn cleanup_staging(&self) {
        self.cleanup_staging_preserving(&std::collections::HashSet::new());
    }

    fn cleanup_staging_preserving(&self, preserved_backups: &std::collections::HashSet<PathBuf>) {
        for (_, backup) in &self.staged {
            if preserved_backups.contains(backup) {
                continue;
            }
            if let Err(e) = std::fs::remove_file(backup) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "[snapshot_timemachine] cleanup backup failed ({}): {e}",
                        backup.display()
                    );
                }
            }
        }
        for tmp in &self.created_tmps {
            if let Err(e) = std::fs::remove_file(tmp) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "[snapshot_timemachine] cleanup tmp failed ({}): {e}",
                        tmp.display()
                    );
                }
            }
        }
    }
}

/// 回滚后强制复验：复用既有 canon 校验命令，不新建任何历史存储。
pub async fn verify_after_restore(root: &Path) -> CanonVerifyOutcome {
    let root_buf = root.to_path_buf();
    let zip = crate::panic_guard::run_guarded_blocking("snapshot_latest_canon_export", move || {
        Ok(latest_canon_export(&root_buf))
    })
    .await
    .ok()
    .flatten();
    let Some(zip) = zip else {
        return CanonVerifyOutcome {
            verified: false,
            detail: "no canon export container found to verify".to_string(),
        };
    };
    let request = crate::canon::export::CanonVerifyRequest {
        zip_path: zip.to_string_lossy().to_string(),
        expected_checksum: None,
        passphrase: None,
    };
    match crate::canon::export::canon_verify_export(request).await {
        Ok(result) => CanonVerifyOutcome {
            verified: result.success,
            detail: format!(
                "canon verify ran on {}: success={} warnings={}",
                zip.to_string_lossy(),
                result.success,
                result.warnings.len()
            ),
        },
        Err(e) => CanonVerifyOutcome {
            verified: false,
            detail: format!("canon verify reported an error: {}", e),
        },
    }
}

fn latest_canon_export(root: &Path) -> Option<PathBuf> {
    let dir = abs(root, "backups");
    if crate::agent_gate_policy::assert_no_symlink_in_ancestors(root, &dir).is_err() {
        return None;
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut visited = 0usize;
    let mut stack = vec![(dir, 0usize)];
    while let Some((d, depth)) = stack.pop() {
        if depth >= 32 || visited >= MAX_TRAVERSAL_ENTRIES {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&d) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= MAX_TRAVERSAL_ENTRIES {
                break;
            }
            visited += 1;
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push((p, depth + 1));
            } else if meta.is_file() && p.extension().map(|e| e == "zip").unwrap_or(false) {
                candidates.push(p);
            }
        }
    }
    candidates.sort();
    candidates.pop()
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn snapshot_list_chain(
    project_path: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<SnapshotChain, String> {
    crate::panic_guard::run_guarded_async("snapshot_list_chain", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        crate::panic_guard::run_guarded_blocking("snapshot_list_chain", move || {
            Ok(snapshot::snapshot_list_chain(
                Path::new(&project_path),
                offset.unwrap_or(0),
                limit.unwrap_or(PAGE_SIZE),
            ))
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn snapshot_preview_point(
    project_path: String,
    snapshot_id: String,
) -> Result<SnapshotDiff, String> {
    crate::panic_guard::run_guarded_async("snapshot_preview_point", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::fs_scope::assert_path(Path::new(&project_path), crate::fs_scope::Access::Read)?;
        crate::panic_guard::run_guarded_blocking("snapshot_preview_point", move || {
            crate::agent_gate_policy::validate_safe_single_segment(&snapshot_id, "snapshot_id")?;
            Ok(snapshot::snapshot_preview_point(
                Path::new(&project_path),
                &snapshot_id,
            ))
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn snapshot_restore_atomic(
    project_path: String,
    snapshot_id: String,
    confirm_token: String,
) -> Result<RestoreOutcome, String> {
    crate::panic_guard::run_guarded_async("snapshot_restore_atomic", async move {
        crate::app_lock::require_unlocked_async().await?;
        let root = PathBuf::from(&project_path);
        crate::fs_scope::assert_path(&root, crate::fs_scope::Access::Write)?;
        let root_for_restore = root.clone();
        let mut result =
            crate::panic_guard::run_guarded_blocking("snapshot_restore_atomic", move || {
                snapshot::snapshot_restore_atomic(&root_for_restore, &snapshot_id, &confirm_token)
            })
            .await?;
        // T4 FILE_MUTATION_LOCK 已在 spawn_blocking 闭包退出时释放，此处安全 .await。
        result.verify = Some(snapshot::verify_after_restore(&root).await);
        Ok(result)
    })
    .await
}

/// 核心同步实现：卡片要求的三个 `pub fn` 在此，命令层只做参数解包与异步复验。
pub mod snapshot {
    use super::*;

    pub fn snapshot_list_chain(root: &Path, offset: usize, limit: usize) -> SnapshotChain {
        super::do_list_chain(root, offset, limit)
    }

    pub fn snapshot_preview_point(root: &Path, snapshot_id: &str) -> SnapshotDiff {
        super::do_preview_point(root, snapshot_id)
    }

    pub fn snapshot_restore_atomic(
        root: &Path,
        snapshot_id: &str,
        confirm_token: &str,
    ) -> Result<RestoreOutcome, String> {
        super::do_restore_atomic(root, snapshot_id, confirm_token)
    }

    pub async fn verify_after_restore(root: &Path) -> CanonVerifyOutcome {
        super::verify_after_restore(root).await
    }
}

#[cfg(test)]
#[path = "snapshot_timemachine_tests.rs"]
mod snapshot_timemachine_tests;

#[cfg(test)]
#[path = "snapshot_timemachine_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "snapshot_timemachine_w3c5_tests.rs"]
mod w3c5_tests;
