//! Agent 写入确认门与循环熔断：Rust 派发层的唯一强制拦截点。
//!
//! 四个文件系统/进程类破坏性操作（删除、批量替换、命令执行）在进入真实副作用前
//! 必须经过 [`gate_authorize`]。受保护区（状态真源、schema、QM、canon）对破坏性操作
//! 一律硬拒绝，任何 actor 都无法绕过；不可重建的目标改为强制人工确认；
//! 同一目标指纹在窗口内重复触发即熔断停机，只有人工 `ResumeAfterHalt` 能解除。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::err_ctx::{lock_recover, rwlock_read_recover, rwlock_write_recover};

// M9-2：目标策略纯层已剥离至 `agent_gate_policy.rs`——file_sync_watch 模式：新文件 + 原文件回引，外部 import 面零变化。
pub(crate) use crate::agent_gate_policy::{
    append_audit, append_audit_batch, audit_dir_path, effective_decision,
    evaluate_governed_entity_archive, fingerprint, halt_path, is_audit_surface, normalize_target,
    outcome, protected_prefix, relative_to_root,
};
pub use crate::agent_gate_policy::{
    classify_rebuild_class, hit_criteria, is_destructive_op, is_protected_target, now_ms,
};

/// 单个确认请求的人工响应窗口；到期未响应即视为拒绝，且不重试。
pub const GATE_TIMEOUT_MS: u64 = 120_000;
/// 循环检测的滑动窗口。
pub const LOOP_WINDOW_MS: u64 = 60_000;
/// 循环检测窗口内同指纹重复达到该次数即熔断。
pub const LOOP_THRESHOLD: u32 = 3;
/// 批量原子新建后的单次内容锁定回滚凭据有效期（仅用于失败补偿，防止误删既有内容）。
pub const ROLLBACK_TICKET_TTL_MS: u64 = 60_000;
/// 内存回滚凭据容量上限；超限时淘汰最早过期的条目。
pub const MAX_ROLLBACK_TICKETS: usize = 64;

pub const GATE_AUDIT_DIR: &str = ".novel/audit";

/// 门的运行时状态是**进程级单例**（授权/待确认/熔断/计数），而 `#[cfg(test)]` 用例会
/// 重置它。任何读写门状态或依赖「授权必须存活到下一次调用」的用例，都必须持这把**跨模块共享**的锁，
/// 否则会表现为「别的模块的用例随机失败」——这类串扰极易被误判成被测代码的缺陷。
#[cfg(test)]
pub(crate) static GATE_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(crate) fn gate_test_serial() -> tokio::sync::MutexGuard<'static, ()> {
    GATE_TEST_LOCK.blocking_lock()
}

#[cfg(test)]
pub(crate) async fn gate_test_serial_async() -> tokio::sync::MutexGuard<'static, ()> {
    GATE_TEST_LOCK.lock().await
}
/// 仅审计用途的追加日志，不构成第二真源。
pub const GATE_AUDIT_FILE: &str = ".novel/audit/gate-audit.jsonl";
/// 熔断标记；进程重启后据此恢复停机态，不自动放行。
pub const GATE_HALT_FILE: &str = ".novel/audit/gate-halt.json";

/// 状态真源与规范层；破坏性操作命中即硬拒绝。
pub const PROTECTED_PREFIXES: [&str; 4] =
    [".novel/status.json", ".novel/schema.md", "QM/", "canon"];

/// 需要经过门的破坏性操作。
pub const DESTRUCTIVE_OPS: [&str; 4] = ["deleteFile", "deleteFolder", "batchReplace", "runCommand"];

/// 可重建性三分类（门的策略依据）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RebuildClass {
    /// 快照内产物，可从 `.novel/snapshots/` 直接还原。
    Rebuildable,
    /// 投影产物，可由既有投影管线重算。
    DerivedRebuildable,
    /// 无法重建：受保护区、未知路径、或外部进程副作用。
    Irreversible,
}

impl RebuildClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            RebuildClass::Rebuildable => "rebuildable",
            RebuildClass::DerivedRebuildable => "derived_rebuildable",
            RebuildClass::Irreversible => "irreversible",
        }
    }
}

/// 请求发起方的信任层级。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateActor {
    User,
    Agent,
    Cli,
    External,
}

impl GateActor {
    pub fn as_str(&self) -> &'static str {
        match self {
            GateActor::User => "user",
            GateActor::Agent => "agent",
            GateActor::Cli => "cli",
            GateActor::External => "external",
        }
    }

    /// 别名，供 TS 侧镜像与命令参数直接使用。
    pub fn parse(raw: &str) -> GateActor {
        match raw {
            "user" => GateActor::User,
            "cli" => GateActor::Cli,
            "external" => GateActor::External,
            _ => GateActor::Agent,
        }
    }
}

/// 门的裁决结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allowed,
    RequireConfirm,
    Denied,
    /// 仅用于人工解除熔断。
    ResumeAfterHalt,
}

impl Decision {
    pub fn as_str(&self) -> &'static str {
        match self {
            Decision::Allowed => "allowed",
            Decision::RequireConfirm => "require_confirm",
            Decision::Denied => "denied",
            Decision::ResumeAfterHalt => "resume_after_halt",
        }
    }
}

/// 前端据此区分「弹确认框」与「直接拒绝」。
pub const GATE_CONFIRM_PREFIX: &str = "GATE_REQUIRE_CONFIRM:";
pub const GATE_DENIED_PREFIX: &str = "GATE_DENIED:";

/// 把门的裁决转成调用方可直接向上返回的错误串。
pub fn gate_error(out: &GateOutcome) -> String {
    match out.decision {
        Decision::RequireConfirm => format!(
            "{}{}:{}",
            GATE_CONFIRM_PREFIX,
            out.request_id.clone().unwrap_or_default(),
            out.reason
        ),
        Decision::Denied => format!(
            "{}{}:{}",
            GATE_DENIED_PREFIX,
            out.decision.as_str(),
            out.reason
        ),
        _ => String::new(),
    }
}

/// `Decision` 的别名，保持卡片里两种拼写都能编译。
pub type GateDecision = Decision;

/// 单个待确认请求。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingGate {
    pub request_id: String,
    pub op: String,
    pub target: String,
    pub class: RebuildClass,
    pub hit_criteria: Vec<String>,
    pub actor: GateActor,
    pub created_at_ms: u64,
    pub deadline_ms: u64,
    pub diff_summary: String,
}

/// 熔断状态（对前端可见）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoopState {
    pub halted: bool,
    pub fingerprint: Option<String>,
    pub halt_request_id: Option<String>,
    pub count: u32,
    pub window_ms: u64,
    pub threshold: u32,
    pub since_ms: Option<u64>,
    pub reason: Option<String>,
}

impl LoopState {
    fn running() -> LoopState {
        LoopState {
            halted: false,
            fingerprint: None,
            halt_request_id: None,
            count: 0,
            window_ms: LOOP_WINDOW_MS,
            threshold: LOOP_THRESHOLD,
            since_ms: None,
            reason: None,
        }
    }
}

/// 门的返回载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GateOutcome {
    pub decision: Decision,
    pub class: RebuildClass,
    pub hit_criteria: Vec<String>,
    pub request_id: Option<String>,
    pub reason: String,
}

impl GateOutcome {
    /// 调用方据此决定是否继续真实副作用。
    pub fn may_proceed(&self) -> bool {
        matches!(self.decision, Decision::Allowed)
    }
}

/// 审计记录；`GATE_AUDIT_FILE` 每行一条。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GateAuditRecord {
    pub ts: u64,
    pub op: String,
    pub target: String,
    pub class: RebuildClass,
    pub hit_criteria: Vec<String>,
    pub decision: Decision,
    pub actor: GateActor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HaltRecord {
    fingerprint: String,
    request_id: String,
    count: u32,
    ts: u64,
    reason: String,
}

#[derive(Debug, Clone)]
struct RollbackTicket {
    content_sha256: [u8; 32],
    expires_at_ms: u64,
}

struct GateState {
    root: Option<PathBuf>,
    root_canon: Option<PathBuf>,
    pending: BTreeMap<String, PendingGate>,
    grants: BTreeMap<String, u64>,
    events: Vec<(String, u64)>,
    timed_out: Vec<String>,
    halt: Option<HaltRecord>,
    counter: u64,
    rollback_tickets: BTreeMap<String, RollbackTicket>,
}

impl GateState {
    fn empty() -> GateState {
        GateState {
            root: None,
            root_canon: None,
            pending: BTreeMap::new(),
            grants: BTreeMap::new(),
            events: Vec::new(),
            timed_out: Vec::new(),
            halt: None,
            counter: 0,
            rollback_tickets: BTreeMap::new(),
        }
    }
}

pub(crate) use crate::agent_gate_policy::{
    build_active_root_cache, same_canonical_root, ActiveRootCache,
};

static GATE: OnceLock<Mutex<GateState>> = OnceLock::new();
static ACTIVE_ROOT: RwLock<Option<ActiveRootCache>> = RwLock::new(None);
/// 内存熔断态快速只读提示；仅在 `GATE` 锁内更新，用于避免已熔断时重复读盘。
static HALTED_HINT: AtomicBool = AtomicBool::new(false);
/// 熔断态/切根单调代次；用于锁外 `gate-halt.json` 读/写与内存态一致性校验。
static HALT_EPOCH: AtomicU64 = AtomicU64::new(0);
/// 仅串行化 `gate-halt.json` 磁盘写/删，绝不与 `GATE` 锁嵌套持有。
static HALT_FILE_IO_LOCK: Mutex<()> = Mutex::new(());
/// 非熔断磁盘探测结果缓存窗口（2 秒）：同根同代次窗口内免去每次普通放行都同步读盘。
const CLEAN_HALT_PROBE_TTL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
struct CleanHaltProbeCache {
    root: PathBuf,
    epoch: u64,
    probed_at: Instant,
}

static CLEAN_HALT_PROBE_CACHE: Mutex<Option<CleanHaltProbeCache>> = Mutex::new(None);

fn invalidate_clean_halt_probe_cache() {
    let mut cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    *cache = None;
}

fn record_clean_halt_probe(root: PathBuf, epoch: u64) {
    let mut cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    *cache = Some(CleanHaltProbeCache {
        root,
        epoch,
        probed_at: Instant::now(),
    });
}

fn has_fresh_clean_halt_probe(root: &Path, epoch: u64) -> bool {
    let cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    cache.as_ref().is_some_and(|entry| {
        entry.epoch == epoch
            && entry.root == root
            && entry.probed_at.elapsed() < CLEAN_HALT_PROBE_TTL
    })
}

/// 阻塞等待后台审计写线程把普通 `Allowed` 审计记录刷入磁盘（用于优雅关闭与测试）。
pub fn flush_gate_audit() {
    crate::agent_gate_policy::flush_audit_writer();
}

fn state() -> &'static Mutex<GateState> {
    GATE.get_or_init(|| Mutex::new(GateState::empty()))
}

/// 项目根；审计与熔断标记都相对于它落盘（由项目创建/打开入口绑定）。
pub fn set_gate_project_root(dir: PathBuf) {
    let cache = build_active_root_cache(&dir);
    let disk_halt = read_halt_from_disk(&dir);
    let (switched_root, epoch, is_clean, probe_root) = {
        let mut g = lock_recover(state());
        let same_root = g
            .root_canon
            .as_deref()
            .is_some_and(|prev| same_canonical_root(prev, cache.stripped_canon.as_ref()));
        if !same_root {
            g.root = Some(dir.clone());
            g.root_canon = Some(cache.stripped_canon.as_ref().clone());
            g.halt = None;
            g.grants.clear();
            g.pending.clear();
            g.events.clear();
            g.timed_out.clear();
            g.rollback_tickets.clear();
            HALT_EPOCH.fetch_add(1, Ordering::AcqRel);
        }
        if g.halt.is_none() {
            g.halt = disk_halt;
        }
        let is_clean = g.halt.is_none();
        HALTED_HINT.store(!is_clean, Ordering::Release);
        let active_raw = g.root.clone().unwrap_or_else(|| dir.clone());
        let mut active = rwlock_write_recover(&ACTIVE_ROOT);
        if !same_root || active.is_none() {
            *active = Some(cache);
        }
        (
            !same_root,
            HALT_EPOCH.load(Ordering::Acquire),
            is_clean,
            active_raw,
        )
    };
    if switched_root {
        crate::mcp_remote_http::clear_remote_credential_cache();
    }
    if is_clean {
        record_clean_halt_probe(probe_root, epoch);
    } else {
        invalidate_clean_halt_probe_cache();
    }
}

/// 返回当前绑定到 `agent_gate` 的活动项目根路径缓存（`RwLock` 读路径，不争抢 `GATE` Mutex）。
pub(crate) fn active_gate_project_root_cached() -> Option<ActiveRootCache> {
    rwlock_read_recover(&ACTIVE_ROOT).clone()
}

/// 返回当前绑定到 `agent_gate` 的活动项目根路径（只读快照，不争抢 `GATE` Mutex）。
pub(crate) fn active_gate_project_root() -> Option<PathBuf> {
    rwlock_read_recover(&ACTIVE_ROOT)
        .as_ref()
        .map(|cache| cache.raw.as_ref().clone())
}

fn read_halt_from_disk(root: &Path) -> Option<HaltRecord> {
    let path = halt_path(root);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            log::error!(
                "[agent_gate] failed to read gate-halt.json at {} (fail-closed halt): {e}",
                path.display()
            );
            return Some(HaltRecord {
                fingerprint: "halt-file-unreadable".to_string(),
                request_id: "halt-disk-corrupt".to_string(),
                count: LOOP_THRESHOLD,
                ts: 0,
                reason: format!("gate-halt.json unreadable (fail-closed): {e}"),
            });
        }
    };
    match serde_json::from_str::<HaltRecord>(raw.trim()) {
        Ok(rec) => Some(rec),
        Err(e) => {
            log::error!(
                "[agent_gate] corrupt gate-halt.json at {} (fail-closed halt): {e}",
                path.display()
            );
            Some(HaltRecord {
                fingerprint: "halt-file-corrupt".to_string(),
                request_id: "halt-disk-corrupt".to_string(),
                count: LOOP_THRESHOLD,
                ts: 0,
                reason: format!("gate-halt.json corrupt JSON (fail-closed): {e}"),
            })
        }
    }
}

fn should_bypass_clean_halt_ttl(op: &str, target: &str) -> bool {
    if is_destructive_op(op) {
        return true;
    }
    let root = active_gate_project_root();
    let effective = relative_to_root(root.as_deref(), target);
    protected_prefix(&effective) || is_audit_surface(&effective)
}

fn probe_disk_halt_outside_lock(
    bypass_clean_ttl: bool,
) -> Option<(PathBuf, u64, Option<HaltRecord>)> {
    if HALTED_HINT.load(Ordering::Acquire) {
        return None;
    }
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    let root = active_gate_project_root()?;
    if !bypass_clean_ttl && has_fresh_clean_halt_probe(&root, epoch) {
        return None;
    }
    if bypass_clean_ttl {
        let path = halt_path(&root);
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if HALT_EPOCH.load(Ordering::Acquire) == epoch {
                    record_clean_halt_probe(root, epoch);
                }
                return None;
            }
            Ok(_) | Err(_) => {
                // 熔断文件存在或遇到任意 I/O 异常时立刻走完整 fail-closed 读盘解析。
            }
        }
    }
    let rec = read_halt_from_disk(&root);
    if rec.is_none() && HALT_EPOCH.load(Ordering::Acquire) == epoch {
        record_clean_halt_probe(root.clone(), epoch);
    } else if rec.is_some() {
        invalidate_clean_halt_probe_cache();
    }
    Some((root, epoch, rec))
}

fn apply_disk_halt_probe(g: &mut GateState, probe: Option<(PathBuf, u64, Option<HaltRecord>)>) {
    if g.halt.is_some() {
        return;
    }
    let Some((probed_root, probed_epoch, Some(rec))) = probe else {
        return;
    };
    if g.root.as_deref() == Some(probed_root.as_path())
        && HALT_EPOCH.load(Ordering::Acquire) == probed_epoch
    {
        g.halt = Some(rec);
        HALTED_HINT.store(true, Ordering::Release);
    }
}

fn persist_halt_to_disk(root: &Path, rec: &HaltRecord, expected_epoch: u64) {
    let _io_guard = lock_recover(&HALT_FILE_IO_LOCK);
    if HALT_EPOCH.load(Ordering::Acquire) != expected_epoch {
        return;
    }
    if let Err(e) = std::fs::create_dir_all(audit_dir_path(root)) {
        log::error!("[agent_gate] failed to create audit dir for halt file: {e}");
    } else if let Ok(body) = serde_json::to_string(rec) {
        let target = halt_path(root);
        if let Err(e) = crate::commands::fs::write_atomic_physical_bytes(&target, body.as_bytes()) {
            log::error!(
                "[agent_gate] failed to atomically persist gate-halt.json at {}: {e}",
                target.display()
            );
        }
    }
}

/// 记录一次同指纹调用；窗口内达到阈值即更新内存熔断态，并返回待锁外落盘的熔断载荷。
fn record_event(
    g: &mut GateState,
    key: &str,
    now: u64,
) -> Option<(Option<PathBuf>, HaltRecord, u64)> {
    g.events
        .retain(|(_, ts)| now.saturating_sub(*ts) <= LOOP_WINDOW_MS);
    g.events.push((key.to_string(), now));
    let count = g.events.iter().filter(|(k, _)| k == key).count() as u32;
    if count >= LOOP_THRESHOLD {
        let request_id = format!("halt-{}-{}", now, g.counter);
        g.counter += 1;
        let rec = HaltRecord {
            fingerprint: key.to_string(),
            request_id,
            count,
            ts: now,
            reason: format!(
                "same target fingerprint repeated {} times within {}ms",
                count, LOOP_WINDOW_MS
            ),
        };
        let epoch = HALT_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
        g.halt = Some(rec.clone());
        HALTED_HINT.store(true, Ordering::Release);
        return Some((g.root.clone(), rec, epoch));
    }
    None
}

/// C13 循环检测入口；返回是否已处于熔断态。
pub fn detect_tool_loop(key: &str, now_ms: u64) -> bool {
    let persist = {
        let mut g = lock_recover(state());
        if g.halt.is_some() {
            return true;
        }
        record_event(&mut g, key, now_ms)
    };
    if let Some((root, rec, epoch)) = persist {
        invalidate_clean_halt_probe_cache();
        if let Some(root) = root {
            persist_halt_to_disk(&root, &rec, epoch);
        }
        return true;
    }
    false
}

fn build_audit_record(
    op: &str,
    target: &str,
    class: RebuildClass,
    hits: &[String],
    decision: Decision,
    actor: GateActor,
) -> GateAuditRecord {
    GateAuditRecord {
        ts: now_ms(),
        op: op.to_string(),
        target: target.to_string(),
        class,
        hit_criteria: hits.to_vec(),
        decision,
        actor,
    }
}

/// 到期未响应的请求一律判为拒绝；返回本次被拒的请求 id。
pub fn sweep_timeouts_impl(now: u64) -> Vec<String> {
    let (root, expired, audits) = {
        let mut g = lock_recover(state());
        let mut audits = Vec::new();
        let expired = sweep_timeouts(&mut g, now, &mut audits);
        (g.root.clone(), expired, audits)
    };
    append_audit_batch(root.as_deref(), &audits);
    expired
}

fn sweep_timeouts(g: &mut GateState, now: u64, audits: &mut Vec<GateAuditRecord>) -> Vec<String> {
    let expired: Vec<String> = g
        .pending
        .iter()
        .filter(|(_, p)| p.deadline_ms <= now)
        .map(|(id, _)| id.clone())
        .collect();
    for id in &expired {
        if let Some(p) = g.pending.remove(id) {
            audits.push(build_audit_record(
                &p.op,
                &p.target,
                p.class,
                &p.hit_criteria,
                Decision::Denied,
                p.actor,
            ));
            g.timed_out.push(p.request_id);
        }
    }
    expired
}

type HaltPersistTask = (PathBuf, HaltRecord, u64);

fn evaluate_gate_locked(
    g: &mut GateState,
    op: &str,
    target: &str,
    actor: GateActor,
    now: u64,
) -> (GateAuditRecord, Option<HaltPersistTask>, GateOutcome) {
    let effective = relative_to_root(g.root.as_deref(), target);
    let hits = hit_criteria(op, &effective, actor);
    let class = classify_rebuild_class(&effective);
    let key = fingerprint(op, &effective);

    // 熔断态优先级最高：必须人工解除，不因重复调用或进程重启而恢复。
    let (decision, request_id, reason, halt_persist) = if let Some(halt) = g.halt.clone() {
        (
            Decision::Denied,
            Some(halt.request_id),
            "loop halted; waiting for human ResumeAfterHalt",
            None,
        )
    } else if protected_prefix(&effective) && is_destructive_op(op) {
        (
            Decision::Denied,
            None,
            "target is a protected truth surface; not bypassable",
            None,
        )
    } else if is_audit_surface(&effective) && actor != GateActor::User {
        (
            Decision::Denied,
            None,
            "audit surface cannot be modified by non-human actors",
            None,
        )
    } else {
        // 非破坏性操作不进门裁决面，也不参与循环计数（否则正常写入会被误判为循环）。
        // **例外**：非人类主体写受保护区——真源面绝不允许被 Agent/CLI/External 静默写入，
        // 这类请求必须落到人工确认（见 `effective_decision`），并参与循环计数。
        let protected_needs_human = protected_prefix(&effective) && actor != GateActor::User;
        if !is_destructive_op(op) && !protected_needs_human {
            (
                Decision::Allowed,
                None,
                "op is not destructive; gate not engaged",
                None,
            )
        } else {
            // 人工已授权的重试**不**计入循环信号（必须在计数之前判定）。
            let granted = match g.grants.get(&key).copied() {
                Some(exp) if exp > now => true,
                Some(_) => {
                    g.grants.remove(&key);
                    false
                }
                None => false,
            };
            if granted {
                (
                    Decision::Allowed,
                    None,
                    "allowed by an unexpired human grant",
                    None,
                )
            } else if let Some((halt_root, halt_rec, halt_epoch)) = record_event(g, &key, now) {
                let request_id = halt_rec.request_id.clone();
                (
                    Decision::Denied,
                    Some(request_id),
                    "loop threshold reached; halted",
                    halt_root.map(|r| (r, halt_rec, halt_epoch)),
                )
            } else {
                let (decision, reason) = effective_decision(op, &effective, class, actor);
                let request_id = if decision == Decision::RequireConfirm {
                    let id = format!("gate-{}-{}", now, g.counter);
                    g.counter += 1;
                    g.pending.insert(
                        id.clone(),
                        PendingGate {
                            request_id: id.clone(),
                            op: op.to_string(),
                            target: effective.clone(),
                            class,
                            hit_criteria: hits.clone(),
                            actor,
                            created_at_ms: now,
                            deadline_ms: now + GATE_TIMEOUT_MS,
                            diff_summary: format!(
                                "{} -> {} ({}, criteria: {})",
                                op,
                                normalize_target(target),
                                class.as_str(),
                                hits.join(",")
                            ),
                        },
                    );
                    Some(id)
                } else {
                    None
                };
                (decision, request_id, reason, None)
            }
        }
    };

    let audit = build_audit_record(op, target, class, &hits, decision, actor);
    (
        audit,
        halt_persist,
        outcome(decision, class, hits, request_id, reason),
    )
}

/// 唯一强制拦截入口；调用方必须在真实副作用之前检查 [`GateOutcome::may_proceed`]。
pub fn gate_authorize(op: &str, target: &str, actor: GateActor) -> GateOutcome {
    let now = now_ms();
    let disk_probe = probe_disk_halt_outside_lock(should_bypass_clean_halt_ttl(op, target));
    let (root, audits, halt_persist, result) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        let root = g.root.clone();
        let (audit, halt_persist, result) = evaluate_gate_locked(&mut g, op, target, actor, now);
        audits.push(audit);
        (root, audits, halt_persist, result)
    };
    if let Some((halt_root, halt_rec, halt_epoch)) = halt_persist {
        invalidate_clean_halt_probe_cache();
        persist_halt_to_disk(&halt_root, &halt_rec, halt_epoch);
    }
    append_audit_batch(root.as_deref(), &audits);
    result
}

fn ct_eq_sha256(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 为 `write_files_atomic` 刚新建的文件登记单次内容锁定回滚凭据（R-2）。
/// 超出 [`MAX_ROLLBACK_TICKETS`] 时淘汰最早过期的条目。
pub(crate) fn register_creation_rollback_ticket(canonical_key: &str, content_sha256: [u8; 32]) {
    let now = now_ms();
    let mut g = lock_recover(state());
    g.rollback_tickets.retain(|_, t| t.expires_at_ms > now);
    g.rollback_tickets.remove(canonical_key);
    while g.rollback_tickets.len() >= MAX_ROLLBACK_TICKETS {
        let Some(oldest_key) = g
            .rollback_tickets
            .iter()
            .min_by_key(|(_, t)| t.expires_at_ms)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        g.rollback_tickets.remove(&oldest_key);
    }
    g.rollback_tickets.insert(
        canonical_key.to_string(),
        RollbackTicket {
            content_sha256,
            expires_at_ms: now.saturating_add(ROLLBACK_TICKET_TTL_MS),
        },
    );
}

/// 后续写入覆盖同一物理文件时立即吊销其新建回滚凭据。
pub(crate) fn invalidate_rollback_ticket(canonical_key: &str) {
    let mut g = lock_recover(state());
    g.rollback_tickets.remove(canonical_key);
}

/// 内容锁定回滚删除的门控入口（R-2）：
/// - 熔断态优先级最高，仍硬拒 `Decision::Denied`；
/// - 凭据未过期且定长 SHA-256 比对一致时单次消耗并放行，落 `rollbackDeleteFile` 审计；
/// - 未命中则释放锁后回落标准 `gate_authorize("deleteFile", ...)`（受保护区仍 100% 硬拒）。
pub(crate) fn gate_authorize_rollback_delete(
    target: &str,
    canonical_key: &str,
    expected_sha256: &[u8; 32],
) -> GateOutcome {
    let now = now_ms();
    let disk_probe = probe_disk_halt_outside_lock(true);
    let (root, audits, early_outcome) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        g.rollback_tickets.retain(|_, t| t.expires_at_ms > now);

        let root = g.root.clone();
        let effective = relative_to_root(root.as_deref(), target);
        let class = classify_rebuild_class(&effective);

        // 熔断态优先级最高：即使持有效回滚凭据也必须硬拒。
        if let Some(halt) = g.halt.clone() {
            let hits = hit_criteria("deleteFile", &effective, GateActor::Agent);
            audits.push(build_audit_record(
                "deleteFile",
                target,
                class,
                &hits,
                Decision::Denied,
                GateActor::Agent,
            ));
            (
                root,
                audits,
                Some(outcome(
                    Decision::Denied,
                    class,
                    hits,
                    Some(halt.request_id),
                    "loop halted; waiting for human ResumeAfterHalt",
                )),
            )
        } else if let Some(ticket) = g.rollback_tickets.get(canonical_key) {
            if ct_eq_sha256(&ticket.content_sha256, expected_sha256) {
                g.rollback_tickets.remove(canonical_key);
                let mut hits = hit_criteria("deleteFile", &effective, GateActor::Agent);
                hits.push("rollback_ticket_verified".to_string());
                audits.push(build_audit_record(
                    "rollbackDeleteFile",
                    target,
                    class,
                    &hits,
                    Decision::Allowed,
                    GateActor::Agent,
                ));
                (
                    root,
                    audits,
                    Some(outcome(
                        Decision::Allowed,
                        class,
                        hits,
                        None,
                        "allowed by single-use creation rollback ticket",
                    )),
                )
            } else {
                (root, audits, None)
            }
        } else {
            (root, audits, None)
        }
    };
    append_audit_batch(root.as_deref(), &audits);
    if let Some(out) = early_outcome {
        return out;
    }
    gate_authorize("deleteFile", target, GateActor::Agent)
}

/// 受治理的派生实体页归档并移除门控入口（Issues #73 / #74）。
pub(crate) fn gate_authorize_governed_entity_archive(
    source_target: &str,
    archive_target: &str,
    reason: &str,
) -> GateOutcome {
    let (now, disk_probe) = (now_ms(), probe_disk_halt_outside_lock(true));
    let (root, audits, result) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        let halt_id = g.halt.as_ref().map(|h| h.request_id.clone());
        let (out, audit) = evaluate_governed_entity_archive(g.root.as_deref(), source_target, archive_target, reason, halt_id);
        audits.push(audit);
        (g.root.clone(), audits, out)
    };
    append_audit_batch(root.as_deref(), &audits);
    result
}

pub fn classify_impl(op: &str, target: &str, actor: GateActor) -> GateOutcome {
    let now = now_ms();
    let disk_probe = probe_disk_halt_outside_lock(should_bypass_clean_halt_ttl(op, target));
    let (root, audits, result) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        let root = g.root.clone();
        let effective = relative_to_root(root.as_deref(), target);
        let hits = hit_criteria(op, &effective, actor);
        let class = classify_rebuild_class(&effective);
        let out = if let Some(halt) = g.halt.clone() {
            outcome(
                Decision::Denied,
                class,
                hits,
                Some(halt.request_id),
                "loop halted; waiting for human ResumeAfterHalt",
            )
        } else {
            let (decision, reason) = effective_decision(op, &effective, class, actor);
            outcome(decision, class, hits, None, reason)
        };
        (root, audits, out)
    };
    append_audit_batch(root.as_deref(), &audits);
    result
}

pub fn pending_impl() -> Vec<PendingGate> {
    let now = now_ms();
    let (root, audits, pending) = {
        let mut g = lock_recover(state());
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        (
            g.root.clone(),
            audits,
            g.pending.values().cloned().collect(),
        )
    };
    append_audit_batch(root.as_deref(), &audits);
    pending
}

pub fn loop_state_impl() -> LoopState {
    let disk_probe = probe_disk_halt_outside_lock(true);
    let mut g = lock_recover(state());
    apply_disk_halt_probe(&mut g, disk_probe);
    match g.halt.clone() {
        Some(h) => LoopState {
            halted: true,
            fingerprint: Some(h.fingerprint),
            halt_request_id: Some(h.request_id),
            count: h.count,
            window_ms: LOOP_WINDOW_MS,
            threshold: LOOP_THRESHOLD,
            since_ms: Some(h.ts),
            reason: Some(h.reason),
        },
        None => LoopState::running(),
    }
}

fn resume_after_halt_impl(
    request_id: &str,
    now: u64,
    disk_probe: Option<(PathBuf, u64, Option<HaltRecord>)>,
) -> Result<GateOutcome, String> {
    // 先在锁内验证熔断态与 request_id 并推进 HALT_EPOCH 阻断在途旧 epoch 的 persist_halt_to_disk 回写，
    // 同时保持内存熔断态（fail-closed）直至磁盘标记确认清除。
    let (root, pre_audits, halt_to_clear) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        let root = g.root.clone();
        let Some(halt) = g.halt.clone() else {
            drop(g);
            append_audit_batch(root.as_deref(), &audits);
            return Err("no halted loop to resume".to_string());
        };
        if halt.request_id != request_id {
            drop(g);
            append_audit_batch(root.as_deref(), &audits);
            return Err(format!(
                "halt request id mismatch: expected {}",
                halt.request_id
            ));
        }
        HALT_EPOCH.fetch_add(1, Ordering::AcqRel);
        (root, audits, halt)
    };
    append_audit_batch(root.as_deref(), &pre_audits);

    if let Some(root_dir) = root.as_deref() {
        let _io_guard = lock_recover(&HALT_FILE_IO_LOCK);
        let path = halt_path(root_dir);
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                invalidate_clean_halt_probe_cache();
                return Err(format!(
                    "failed to remove gate-halt.json at {} (halt preserved fail-closed): {e}",
                    path.display()
                ));
            }
        }
    }

    let cleared_root = {
        let mut g = lock_recover(state());
        let Some(current_halt) = g.halt.as_ref() else {
            return Err("no halted loop to resume".to_string());
        };
        if current_halt.request_id != request_id {
            return Err(format!(
                "halt request id mismatch: expected {}",
                current_halt.request_id
            ));
        }
        g.halt = None;
        g.events.clear();
        HALTED_HINT.store(false, Ordering::Release);
        HALT_EPOCH.fetch_add(1, Ordering::AcqRel);
        g.root.clone()
    };
    invalidate_clean_halt_probe_cache();

    let rec = GateAuditRecord {
        ts: now,
        op: "resumeAfterHalt".to_string(),
        target: halt_to_clear.fingerprint,
        class: RebuildClass::Irreversible,
        hit_criteria: vec!["loop_halted".to_string()],
        decision: Decision::ResumeAfterHalt,
        actor: GateActor::User,
    };
    append_audit(cleared_root.as_deref(), &rec);
    Ok(outcome(
        Decision::ResumeAfterHalt,
        RebuildClass::Irreversible,
        vec!["loop_halted".to_string()],
        Some(halt_to_clear.request_id),
        "halt cleared by human",
    ))
}

/// 人工裁决：确认放行、拒绝、或解除熔断。
pub fn resolve_impl(
    request_id: &str,
    decision: Decision,
    note: &str,
) -> Result<GateOutcome, String> {
    let now = now_ms();
    let disk_probe = probe_disk_halt_outside_lock(true);

    if decision == Decision::ResumeAfterHalt {
        let _ = note;
        return resume_after_halt_impl(request_id, now, disk_probe);
    }

    let (root, audits, result) = {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, disk_probe);
        let mut audits = Vec::new();
        let _ = sweep_timeouts(&mut g, now, &mut audits);
        let root = g.root.clone();

        if g.timed_out.iter().any(|id| id == request_id) {
            (
                root,
                audits,
                Ok(outcome(
                    Decision::Denied,
                    RebuildClass::Irreversible,
                    vec!["timeout".to_string()],
                    Some(request_id.to_string()),
                    "request timed out; denied and not retried",
                )),
            )
        } else if let Some(p) = g.pending.remove(request_id) {
            let res = match decision {
                Decision::Allowed => {
                    let key = fingerprint(&p.op, &p.target);
                    g.grants.insert(key, now + GATE_TIMEOUT_MS);
                    audits.push(build_audit_record(
                        &p.op,
                        &p.target,
                        p.class,
                        &p.hit_criteria,
                        Decision::Allowed,
                        GateActor::User,
                    ));
                    Ok(outcome(
                        Decision::Allowed,
                        p.class,
                        p.hit_criteria,
                        Some(p.request_id),
                        "confirmed by human",
                    ))
                }
                Decision::Denied => {
                    audits.push(build_audit_record(
                        &p.op,
                        &p.target,
                        p.class,
                        &p.hit_criteria,
                        Decision::Denied,
                        GateActor::User,
                    ));
                    Ok(outcome(
                        Decision::Denied,
                        p.class,
                        p.hit_criteria,
                        Some(p.request_id),
                        "rejected by human",
                    ))
                }
                Decision::RequireConfirm | Decision::ResumeAfterHalt => {
                    Err("resolve accepts only human confirm or reject".to_string())
                }
            };
            (root, audits, res)
        } else {
            (
                root,
                audits,
                Err(format!("unknown gate request: {}", request_id)),
            )
        }
    };
    append_audit_batch(root.as_deref(), &audits);
    result
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn confirm_gate_classify(
    op: String,
    target: String,
    actor: Option<String>,
) -> Result<GateDecision, String> {
    crate::panic_guard::run_guarded_async("confirm_gate_classify", async move {
        crate::app_lock::require_unlocked_async().await?;
        let actor = actor
            .as_deref()
            .map(GateActor::parse)
            .unwrap_or(GateActor::Agent);
        crate::panic_guard::run_guarded_blocking("confirm_gate_classify", move || {
            Ok(classify_impl(&op, &target, actor).decision)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn confirm_gate_pending() -> Result<Vec<PendingGate>, String> {
    crate::panic_guard::run_guarded_async("confirm_gate_pending", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking("confirm_gate_pending", || Ok(pending_impl()))
            .await
    })
    .await
}

#[tauri::command]
pub async fn confirm_gate_resolve(
    request_id: String,
    decision: Decision,
    note: Option<String>,
) -> Result<GateOutcome, String> {
    crate::panic_guard::run_guarded_async("confirm_gate_resolve", async move {
        crate::app_lock::require_unlocked_async().await?;
        let note = note.unwrap_or_default();
        crate::panic_guard::run_guarded_blocking("confirm_gate_resolve", move || {
            resolve_impl(&request_id, decision, &note)
        })
        .await
    })
    .await
}

#[tauri::command]
pub async fn confirm_gate_loop_state() -> Result<LoopState, String> {
    crate::panic_guard::run_guarded_async("confirm_gate_loop_state", async move {
        crate::app_lock::require_unlocked_async().await?;
        crate::panic_guard::run_guarded_blocking(
            "confirm_gate_loop_state",
            || Ok(loop_state_impl()),
        )
        .await
    })
    .await
}

#[cfg(test)]
pub fn __reset_state_for_test() {
    let root = active_gate_project_root();
    let disk_halt = root.as_deref().and_then(read_halt_from_disk);
    {
        let mut g = lock_recover(state());
        let preserved_root = g.root.clone();
        let preserved_root_canon = g.root_canon.clone();
        *g = GateState::empty();
        g.root = preserved_root;
        g.root_canon = preserved_root_canon;
        g.halt = disk_halt;
        HALTED_HINT.store(g.halt.is_some(), Ordering::Release);
        HALT_EPOCH.fetch_add(1, Ordering::AcqRel);
    }
    invalidate_clean_halt_probe_cache();
}

#[cfg(test)]
#[path = "agent_gate_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "agent_gate_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "agent_gate_w3c5_tests.rs"]
mod w3c5_tests;
