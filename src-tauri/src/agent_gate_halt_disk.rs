//! Agent 写入确认门的熔断磁盘持久化与非熔断探针缓存（从 `agent_gate.rs` 拆分以维持单文件体积棘轮 <= 1200 行）。
//!
//! 职责边界：
//! - 管理 `gate-halt.json` 的原子落盘、fail-closed 读盘与人工 `ResumeAfterHalt` 清除；
//! - 维护跨线程只读快速提示 `HALTED_HINT`、代次计数 `HALT_EPOCH` 与 2 秒清洁探测缓存，
//!   严禁与 `agent_gate::GATE` 锁嵌套持有 `HALT_FILE_IO_LOCK`。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::agent_gate_policy::{
    audit_dir_path, halt_path, is_audit_surface, is_destructive_op, protected_prefix,
    relative_to_root,
};
use crate::err_ctx::lock_recover;

use super::{active_gate_project_root, GateState, LOOP_THRESHOLD};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct HaltRecord {
    pub(super) fingerprint: String,
    pub(super) request_id: String,
    pub(super) count: u32,
    pub(super) ts: u64,
    pub(super) reason: String,
}

/// 内存熔断态快速只读提示；仅在 `GATE` 锁内更新，用于避免已熔断时重复读盘。
pub(super) static HALTED_HINT: AtomicBool = AtomicBool::new(false);
/// 熔断态/切根单调代次；用于锁外 `gate-halt.json` 读/写与内存态一致性校验。
pub(super) static HALT_EPOCH: AtomicU64 = AtomicU64::new(0);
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

pub(super) fn invalidate_clean_halt_probe_cache() {
    let mut cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    *cache = None;
}

pub(super) fn record_clean_halt_probe(root: PathBuf, epoch: u64) {
    let mut cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    *cache = Some(CleanHaltProbeCache {
        root,
        epoch,
        probed_at: Instant::now(),
    });
}

pub(super) fn has_fresh_clean_halt_probe(root: &Path, epoch: u64) -> bool {
    let cache = lock_recover(&CLEAN_HALT_PROBE_CACHE);
    cache.as_ref().is_some_and(|entry| {
        entry.epoch == epoch
            && entry.root == root
            && entry.probed_at.elapsed() < CLEAN_HALT_PROBE_TTL
    })
}

pub(super) fn read_halt_from_disk(root: &Path) -> Option<HaltRecord> {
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

pub(super) fn should_bypass_clean_halt_ttl(op: &str, target: &str) -> bool {
    if is_destructive_op(op) {
        return true;
    }
    let root = active_gate_project_root();
    let effective = relative_to_root(root.as_deref(), target);
    protected_prefix(&effective) || is_audit_surface(&effective)
}

pub(super) fn probe_disk_halt_outside_lock(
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

pub(super) fn apply_disk_halt_probe(
    g: &mut GateState,
    probe: Option<(PathBuf, u64, Option<HaltRecord>)>,
) {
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

pub(super) fn persist_halt_to_disk(root: &Path, rec: &HaltRecord, expected_epoch: u64) {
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

pub(super) fn remove_halt_file_from_disk(root_dir: &Path) -> Result<(), String> {
    let _io_guard = lock_recover(&HALT_FILE_IO_LOCK);
    let path = halt_path(root_dir);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            invalidate_clean_halt_probe_cache();
            Err(format!(
                "failed to remove gate-halt.json at {} (halt preserved fail-closed): {e}",
                path.display()
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn halt_disk_persist_read_corrupt_and_remove_roundtrip() {
        let _serial = crate::agent_gate::gate_test_serial();
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path();

        assert!(read_halt_from_disk(root).is_none());

        let epoch = HALT_EPOCH.load(Ordering::Acquire);
        let rec = HaltRecord {
            fingerprint: "fp-test-1".to_string(),
            request_id: "req-42".to_string(),
            count: LOOP_THRESHOLD,
            ts: 1_700_000_000,
            reason: "loop detected".to_string(),
        };
        persist_halt_to_disk(root, &rec, epoch);
        let loaded = read_halt_from_disk(root).expect("persisted halt should load");
        assert_eq!(loaded.fingerprint, "fp-test-1");
        assert_eq!(loaded.request_id, "req-42");

        // 过期 epoch 写入必须被跳过（避免旧代次覆盖已恢复态）。
        let stale = HaltRecord {
            fingerprint: "fp-stale".to_string(),
            ..rec.clone()
        };
        persist_halt_to_disk(root, &stale, epoch.wrapping_add(99));
        assert_eq!(
            read_halt_from_disk(root).unwrap().fingerprint,
            "fp-test-1"
        );

        // 损坏 JSON 必须 fail-closed 返回熔断记录而非静默放行。
        std::fs::write(halt_path(root), "{corrupt json").expect("write corrupt");
        let corrupt = read_halt_from_disk(root).expect("corrupt halt must fail closed");
        assert_eq!(corrupt.fingerprint, "halt-file-corrupt");

        remove_halt_file_from_disk(root).expect("remove halt file");
        assert!(read_halt_from_disk(root).is_none());
        // 再次删除（NotFound）应幂等成功。
        remove_halt_file_from_disk(root).expect("idempotent remove");
    }

    #[test]
    fn clean_halt_probe_cache_tracks_root_and_epoch() {
        let _serial = crate::agent_gate::gate_test_serial();
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path().to_path_buf();

        invalidate_clean_halt_probe_cache();
        assert!(!has_fresh_clean_halt_probe(&root, 7));

        record_clean_halt_probe(root.clone(), 7);
        assert!(has_fresh_clean_halt_probe(&root, 7));
        assert!(!has_fresh_clean_halt_probe(&root, 8));
        assert!(!has_fresh_clean_halt_probe(&root.join("other"), 7));

        invalidate_clean_halt_probe_cache();
        assert!(!has_fresh_clean_halt_probe(&root, 7));
    }
}
