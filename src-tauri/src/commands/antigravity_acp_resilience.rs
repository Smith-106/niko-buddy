// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Per-slot resilience primitives for Antigravity ACP:
//! 1. `RefreshCooldown` — `Instant`-based per-slot cooldown window that prevents
//!    MCP staleness preflight refresh storms when reconnecting or rotating tokens
//!    (distinct from `mcp_server::RateLimiter`, which limits HTTP tool requests).
//! 2. `ResumableSlotMetadata` / `SlotRuntime` — tracks per-slot resumable session
//!    identity and unexpected-exit state without cross-slot coupling.
//! 3. `SlotConnectionContainer<T>` / `AcpSlotPool<T>` — isolates connection handles,
//!    monotonic `conn_epoch`, and poison-safe `ProcessTree` `exit_guard`s per
//!    `AcpRoleSlot` so disconnecting or crashing one slot never cascades to others.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

use super::antigravity_acp::AcpRoleSlot;
use super::process_tree::ProcessTree;

/// Default cooldown between automatic preflight MCP `session/load` refreshes on a slot.
pub const DEFAULT_MCP_REFRESH_COOLDOWN_SECS: u64 = 10;

/// Cached workspace + transport settings captured on initial `connect` so secondary
/// role slots (`reviewer`, `architect`) or EOF-resumed sessions can lazily spawn
/// their own isolated `agy acp` process with consistent flags.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct LogicalConnectConfig {
    pub connect_cwd: Option<String>,
    pub connect_parent_code_repo_warning: Option<String>,
    pub http_mcp_enabled: bool,
    pub additional_dirs: Vec<String>,
    pub selected_agent: Option<String>,
    pub sandbox: bool,
}

/// Resumable session metadata retained in memory for a slot after an unexpected EOF/crash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumableSlotMetadata {
    pub slot: String,
    pub session_id: String,
    pub cwd: String,
    pub attach_local_mcp: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_profile: Option<String>,
}

/// Monotonic `Instant`-backed cooldown tracker limiting consecutive automatic
/// preflight MCP refresh (`session/load`) attempts per `AcpRoleSlot`.
///
/// Separate from `mcp_server::RateLimiter` (which enforces sliding HTTP request quotas).
#[derive(Debug)]
pub(crate) struct RefreshCooldown {
    cooldown: Duration,
    last_attempts: StdMutex<HashMap<AcpRoleSlot, Instant>>,
}

impl Default for RefreshCooldown {
    fn default() -> Self {
        Self::new(Duration::from_secs(DEFAULT_MCP_REFRESH_COOLDOWN_SECS))
    }
}

impl RefreshCooldown {
    pub fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            last_attempts: StdMutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub fn cooldown_duration(&self) -> Duration {
        self.cooldown
    }

    /// Attempt to consume a refresh budget for `slot` at timestamp `now`.
    /// Returns `Ok(())` and records `now` if allowed, or `Err(remaining)` if still
    /// inside the cooldown window. Poison-safe on panicked lock holders.
    pub fn try_acquire_at(&self, slot: AcpRoleSlot, now: Instant) -> Result<(), Duration> {
        let mut guard = match self.last_attempts.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(prev) = guard.get(&slot) {
            let elapsed = now.saturating_duration_since(*prev);
            if elapsed < self.cooldown {
                return Err(self.cooldown - elapsed);
            }
        }
        guard.insert(slot, now);
        Ok(())
    }

    pub fn try_acquire(&self, slot: AcpRoleSlot) -> Result<(), Duration> {
        self.try_acquire_at(slot, Instant::now())
    }

    /// Query remaining wait duration for `slot` at `now` without mutating state.
    #[cfg(test)]
    pub fn remaining_at(&self, slot: AcpRoleSlot, now: Instant) -> Option<Duration> {
        let guard = match self.last_attempts.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.get(&slot).and_then(|prev| {
            let elapsed = now.saturating_duration_since(*prev);
            if elapsed < self.cooldown {
                Some(self.cooldown - elapsed)
            } else {
                None
            }
        })
    }

    pub fn clear(&self, slot: AcpRoleSlot) {
        let mut guard = match self.last_attempts.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.remove(&slot);
    }

    pub fn clear_all(&self) {
        let mut guard = match self.last_attempts.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clear();
    }
}

/// Per-slot health and resumable session metadata updated across connects,
/// session lifecycle transitions, and demux EOF exits.
#[derive(Debug, Default)]
pub(crate) struct SlotRuntime {
    resumable: StdMutex<Option<ResumableSlotMetadata>>,
    last_exit_reason: StdMutex<Option<String>>,
    /// Per-prompt Fail-Closed 权限确认超时（毫秒）；0 表示交互模式无超时。
    permission_timeout_ms: AtomicU64,
    /// `session/load` 历史重放计数器，大于 0 时抑制扩展通知转发。
    session_load_replay_depth: AtomicUsize,
}

/// RAII 守卫：在 `session/load` 重放期间标记 `SlotRuntime`，离开作用域自动递减恢复。
pub(crate) struct SessionLoadReplayGuard {
    runtime: Arc<SlotRuntime>,
}

impl Drop for SessionLoadReplayGuard {
    fn drop(&mut self) {
        self.runtime
            .session_load_replay_depth
            .fetch_sub(1, Ordering::AcqRel);
    }
}

impl SlotRuntime {
    pub fn set_permission_timeout_ms(&self, timeout_ms: u64) {
        self.permission_timeout_ms
            .store(timeout_ms, Ordering::Release);
    }

    pub fn permission_timeout_ms(&self) -> u64 {
        self.permission_timeout_ms.load(Ordering::Acquire)
    }

    pub fn enter_session_load_replay(self: &Arc<Self>) -> SessionLoadReplayGuard {
        self.session_load_replay_depth
            .fetch_add(1, Ordering::AcqRel);
        SessionLoadReplayGuard {
            runtime: Arc::clone(self),
        }
    }

    pub fn is_replaying_session_load(&self) -> bool {
        self.session_load_replay_depth.load(Ordering::Acquire) > 0
    }

    pub fn set_resumable(&self, meta: ResumableSlotMetadata) {
        let mut guard = match self.resumable.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some(meta);
    }

    pub fn get_resumable(&self) -> Option<ResumableSlotMetadata> {
        let guard = match self.resumable.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clone()
    }

    pub fn clear_resumable(&self) {
        let mut guard = match self.resumable.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = None;
    }

    pub fn set_last_exit_reason(&self, reason: Option<String>) {
        let mut guard = match self.last_exit_reason.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = reason;
    }

    #[cfg(test)]
    pub fn last_exit_reason(&self) -> Option<String> {
        let guard = match self.last_exit_reason.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clone()
    }
}

/// Take a `ProcessTree` from `exit_guard` outside the `StdMutex` so async callers can
/// invoke `terminate_async().await` without blocking a Tokio worker thread (RS-11).
pub(crate) fn take_slot_exit_guard(
    exit_guard: &StdMutex<Option<(u64, ProcessTree)>>,
) -> Option<ProcessTree> {
    let mut guard = match exit_guard.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.take().map(|(_, tree)| tree)
}

/// Take a `ProcessTree` from `exit_guard` only when its stored epoch matches `expected_epoch`.
pub(crate) fn take_slot_exit_guard_if_epoch(
    exit_guard: &StdMutex<Option<(u64, ProcessTree)>>,
    expected_epoch: u64,
) -> Option<ProcessTree> {
    let mut guard = match exit_guard.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.as_ref().is_some_and(|(ep, _)| *ep == expected_epoch) {
        guard.take().map(|(_, tree)| tree)
    } else {
        None
    }
}

/// Clear a `ProcessTree` `exit_guard` synchronously regardless of mutex poisoning.
pub(crate) fn clear_slot_exit_guard(exit_guard: &StdMutex<Option<(u64, ProcessTree)>>) {
    let _ = take_slot_exit_guard(exit_guard);
}

/// Clear a `ProcessTree` `exit_guard` only when its stored epoch matches `expected_epoch`.
#[cfg(test)]
pub(crate) fn clear_slot_exit_guard_if_epoch(
    exit_guard: &StdMutex<Option<(u64, ProcessTree)>>,
    expected_epoch: u64,
) {
    let _ = take_slot_exit_guard_if_epoch(exit_guard, expected_epoch);
}

/// Isolated per-`AcpRoleSlot` connection container owning:
/// - its own optional active connection (`conn`),
/// - its own lazy-connect serialization lock (`connect_lock`),
/// - its own monotonic `conn_epoch` generation fence,
/// - its own synchronous `ProcessTree` `exit_guard` (`RunEvent::Exit` safety),
/// - its own `SlotRuntime` health/resumability tracker.
pub(crate) struct SlotConnectionContainer<T> {
    pub slot: AcpRoleSlot,
    pub conn: Arc<AsyncMutex<Option<T>>>,
    pub connect_lock: Arc<AsyncMutex<()>>,
    pub conn_epoch: Arc<AtomicU64>,
    pub exit_guard: Arc<StdMutex<Option<(u64, ProcessTree)>>>,
    pub runtime: Arc<SlotRuntime>,
}

impl<T> SlotConnectionContainer<T> {
    pub fn new(slot: AcpRoleSlot) -> Self {
        Self {
            slot,
            conn: Arc::new(AsyncMutex::new(None)),
            connect_lock: Arc::new(AsyncMutex::new(())),
            conn_epoch: Arc::new(AtomicU64::new(0)),
            exit_guard: Arc::new(StdMutex::new(None)),
            runtime: Arc::new(SlotRuntime::default()),
        }
    }

    pub fn bump_epoch(&self) -> u64 {
        self.conn_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn current_epoch(&self) -> u64 {
        self.conn_epoch.load(Ordering::Acquire)
    }

    pub fn install_exit_guard_if_epoch(
        &self,
        expected_epoch: u64,
        tree: Option<ProcessTree>,
    ) -> bool {
        let mut guard = match self.exit_guard.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if self.conn_epoch.load(Ordering::Acquire) != expected_epoch {
            drop(tree);
            return false;
        }
        *guard = tree.map(|t| (expected_epoch, t));
        true
    }

    /// Synchronously fence, clear `ProcessTree`, and invoke `kill_fn` if `conn` is uncontended.
    pub fn stop_sync_with<F>(&self, kill_fn: F)
    where
        F: FnOnce(&mut T),
    {
        self.conn_epoch.fetch_add(1, Ordering::AcqRel);
        clear_slot_exit_guard(&self.exit_guard);
        if let Ok(mut guard) = self.conn.try_lock() {
            if let Some(mut active) = guard.take() {
                kill_fn(&mut active);
            }
        }
    }
}

/// Fixed 3-slot container pool (`Writer`, `Reviewer`, `Architect`) avoiding
/// global map locks so operations on one slot never contend with or cascade to another.
pub(crate) struct AcpSlotPool<T> {
    slots: [Arc<SlotConnectionContainer<T>>; 3],
    active_slot: StdMutex<AcpRoleSlot>,
    logical_connect: StdMutex<Option<LogicalConnectConfig>>,
    pub refresh_cooldown: RefreshCooldown,
}

impl<T> Default for AcpSlotPool<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> AcpSlotPool<T> {
    pub fn new() -> Self {
        Self {
            slots: [
                Arc::new(SlotConnectionContainer::new(AcpRoleSlot::Writer)),
                Arc::new(SlotConnectionContainer::new(AcpRoleSlot::Reviewer)),
                Arc::new(SlotConnectionContainer::new(AcpRoleSlot::Architect)),
            ],
            active_slot: StdMutex::new(AcpRoleSlot::Writer),
            logical_connect: StdMutex::new(None),
            refresh_cooldown: RefreshCooldown::default(),
        }
    }

    fn slot_index(slot: AcpRoleSlot) -> usize {
        match slot {
            AcpRoleSlot::Writer => 0,
            AcpRoleSlot::Reviewer => 1,
            AcpRoleSlot::Architect => 2,
        }
    }

    pub fn container(&self, slot: AcpRoleSlot) -> &Arc<SlotConnectionContainer<T>> {
        &self.slots[Self::slot_index(slot)]
    }

    pub fn all_containers(&self) -> [&Arc<SlotConnectionContainer<T>>; 3] {
        [&self.slots[0], &self.slots[1], &self.slots[2]]
    }

    pub fn active_slot(&self) -> AcpRoleSlot {
        let guard = match self.active_slot.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard
    }

    pub fn set_active_slot(&self, slot: AcpRoleSlot) {
        let mut guard = match self.active_slot.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = slot;
    }

    pub fn logical_connect_config(&self) -> Option<LogicalConnectConfig> {
        let guard = match self.logical_connect.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.clone()
    }

    pub fn set_logical_connect_config(&self, config: Option<LogicalConnectConfig>) {
        let mut guard = match self.logical_connect.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = config;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_cooldown_enforces_per_slot_window_and_allows_after_expiry() {
        let cooldown = RefreshCooldown::new(Duration::from_secs(10));
        let t0 = Instant::now();

        // First acquire succeeds cleanly on Writer; Reviewer has independent budget.
        assert_eq!(cooldown.cooldown_duration(), Duration::from_secs(10));
        assert_eq!(cooldown.try_acquire_at(AcpRoleSlot::Writer, t0), Ok(()));
        assert_eq!(
            cooldown.try_acquire_at(AcpRoleSlot::Reviewer, t0 + Duration::from_secs(1)),
            Ok(())
        );

        // Immediate retry on Writer within 10s fails with exact remaining wait.
        let err = cooldown
            .try_acquire_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(3))
            .expect_err("retry within cooldown must be blocked");
        assert_eq!(err, Duration::from_secs(7));
        assert_eq!(
            cooldown.remaining_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(3)),
            Some(Duration::from_secs(7))
        );

        // Exact boundary (t0 + 10s) allows refresh again and restarts cooldown.
        assert_eq!(
            cooldown.try_acquire_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(10)),
            Ok(())
        );
        assert!(cooldown
            .try_acquire_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(12))
            .is_err());

        // Clearing Writer allows immediate retry while leaving Reviewer untouched.
        cooldown.clear(AcpRoleSlot::Writer);
        assert_eq!(
            cooldown.try_acquire_at(AcpRoleSlot::Writer, t0 + Duration::from_secs(12)),
            Ok(())
        );
        assert!(cooldown
            .try_acquire_at(AcpRoleSlot::Reviewer, t0 + Duration::from_secs(5))
            .is_err());
    }

    #[test]
    fn refresh_cooldown_and_slot_runtime_recover_from_poisoned_mutexes() {
        let cooldown = Arc::new(RefreshCooldown::new(Duration::from_secs(5)));
        let poison_cd = Arc::clone(&cooldown);
        let _ = std::thread::spawn(move || {
            let _g = poison_cd.last_attempts.lock().unwrap();
            panic!("poison refresh cooldown");
        })
        .join();
        assert!(cooldown.last_attempts.is_poisoned());
        assert_eq!(
            cooldown.try_acquire_at(AcpRoleSlot::Architect, Instant::now()),
            Ok(())
        );

        let runtime = Arc::new(SlotRuntime::default());
        let poison_rt = Arc::clone(&runtime);
        let _ = std::thread::spawn(move || {
            let _g = poison_rt.resumable.lock().unwrap();
            panic!("poison slot runtime");
        })
        .join();
        assert!(runtime.resumable.is_poisoned());
        runtime.set_resumable(ResumableSlotMetadata {
            slot: "architect".to_string(),
            session_id: "sess-a1".to_string(),
            cwd: "/novel".to_string(),
            attach_local_mcp: true,
            mcp_profile: Some("architect".to_string()),
        });
        assert_eq!(
            runtime.get_resumable().map(|m| m.session_id),
            Some("sess-a1".to_string())
        );
        runtime.set_last_exit_reason(Some("eof".to_string()));
        assert_eq!(runtime.last_exit_reason().as_deref(), Some("eof"));
    }

    #[tokio::test]
    async fn slot_pool_isolates_epoch_and_connection_across_slots() {
        let pool: AcpSlotPool<&'static str> = AcpSlotPool::new();
        *pool.container(AcpRoleSlot::Writer).conn.lock().await = Some("writer-conn");
        *pool.container(AcpRoleSlot::Reviewer).conn.lock().await = Some("reviewer-conn");
        *pool.container(AcpRoleSlot::Architect).conn.lock().await = Some("architect-conn");

        let writer_ep = pool.container(AcpRoleSlot::Writer).bump_epoch();
        let arch_ep = pool.container(AcpRoleSlot::Architect).bump_epoch();

        // Stopping Architect must NEVER bump Writer's epoch or clear Writer/Reviewer connections.
        let mut killed = Vec::new();
        pool.container(AcpRoleSlot::Architect)
            .stop_sync_with(|v| killed.push(*v));

        assert_eq!(killed, vec!["architect-conn"]);
        assert_eq!(
            pool.container(AcpRoleSlot::Writer).current_epoch(),
            writer_ep
        );
        assert_eq!(
            pool.container(AcpRoleSlot::Architect).current_epoch(),
            arch_ep + 1
        );
        assert_eq!(
            *pool.container(AcpRoleSlot::Writer).conn.lock().await,
            Some("writer-conn")
        );
        assert_eq!(
            *pool.container(AcpRoleSlot::Reviewer).conn.lock().await,
            Some("reviewer-conn")
        );
        assert!(pool
            .container(AcpRoleSlot::Architect)
            .conn
            .lock()
            .await
            .is_none());
    }
}

#[cfg(test)]
#[path = "antigravity_acp_resilience_w3c5_tests.rs"]
mod w3c5_tests;
