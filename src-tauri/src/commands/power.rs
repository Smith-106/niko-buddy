// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Wake-lock commands exposed via Tauri IPC.
//!
//! On Windows, prevents the system from entering sleep while a long-running
//! generation/review task is active. The frontend calls `acquire_wake_lock`
//! when a long task starts and `release_wake_lock` when it finishes.
//!
//! Implementation uses `SetThreadExecutionState` (thread-local, no kernel
//! handle to leak). On non-Windows targets these are no-ops that return
//! `false` so callers know the guard is inert (Niko Buddy is Windows-only
//! today, but keeping a graceful fallback avoids a hard failure if the app
//! is ever run elsewhere).

#[cfg(target_os = "macos")]
use std::sync::Mutex;

/// Windows 专用常驻 OS 线程唤醒锁（R2-S10）：
/// `SetThreadExecutionState` 为线程局部 API，若直接在 Tokio async worker 上调用，
/// acquire 与 release 落在不同 OS 线程会导致工作线程永久阻止系统休眠。
/// 此模块在单一常驻 OS 线程 `nb-wake-lock` 内维护 `ref_count` 并串行调用 Win32 API。
#[cfg(target_os = "windows")]
mod win_wake {
    use std::sync::{mpsc, Mutex, OnceLock};
    use std::thread;

    use windows::Win32::System::Power::{
        SetThreadExecutionState, ES_AWAYMODE_REQUIRED, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };

    enum WakeCmd {
        Acquire(mpsc::Sender<Result<bool, String>>),
        Release(mpsc::Sender<Result<bool, String>>),
        #[cfg(test)]
        DebugState(mpsc::Sender<(usize, thread::ThreadId)>),
    }

    static WAKE_TX: OnceLock<Result<Mutex<mpsc::Sender<WakeCmd>>, String>> = OnceLock::new();

    fn sender() -> Result<mpsc::Sender<WakeCmd>, String> {
        let init = WAKE_TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<WakeCmd>();
            thread::Builder::new()
                .name("nb-wake-lock".to_string())
                .spawn(move || {
                    let mut ref_count: usize = 0;
                    while let Ok(cmd) = rx.recv() {
                        match cmd {
                            WakeCmd::Acquire(reply) => {
                                let res = if ref_count == 0 {
                                    // SAFETY: SetThreadExecutionState is a thread-local kernel32
                                    // call executed exclusively on this dedicated OS thread with
                                    // compile-time constant flags.
                                    let prev = unsafe {
                                        SetThreadExecutionState(
                                            ES_CONTINUOUS
                                                | ES_SYSTEM_REQUIRED
                                                | ES_AWAYMODE_REQUIRED,
                                        )
                                    };
                                    if prev.0 != 0 {
                                        ref_count = 1;
                                        Ok(true)
                                    } else {
                                        Ok(false)
                                    }
                                } else {
                                    ref_count = ref_count.saturating_add(1);
                                    Ok(true)
                                };
                                let _ = reply.send(res);
                            }
                            WakeCmd::Release(reply) => {
                                let res = if ref_count == 0 {
                                    // 幂等释放：引用计数为 0 时仍返回 Ok(true)。
                                    Ok(true)
                                } else {
                                    ref_count -= 1;
                                    if ref_count == 0 {
                                        // SAFETY: ES_CONTINUOUS alone clears execution state flags
                                        // on this exact dedicated OS thread.
                                        let prev =
                                            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                                        Ok(prev.0 != 0)
                                    } else {
                                        Ok(true)
                                    }
                                };
                                let _ = reply.send(res);
                            }
                            #[cfg(test)]
                            WakeCmd::DebugState(reply) => {
                                let _ = reply.send((ref_count, thread::current().id()));
                            }
                        }
                    }
                })
                .map_err(|e| format!("failed to spawn nb-wake-lock thread: {e}"))?;
            Ok(Mutex::new(tx))
        });
        match init {
            Ok(mutex) => Ok(crate::err_ctx::lock_recover(mutex).clone()),
            Err(e) => Err(e.clone()),
        }
    }

    pub(super) fn acquire() -> Result<bool, String> {
        let tx = sender()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WakeCmd::Acquire(reply_tx))
            .map_err(|_| "nb-wake-lock thread disconnected".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "nb-wake-lock thread dropped reply".to_string())?
    }

    pub(super) fn release() -> Result<bool, String> {
        let tx = sender()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WakeCmd::Release(reply_tx))
            .map_err(|_| "nb-wake-lock thread disconnected".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "nb-wake-lock thread dropped reply".to_string())?
    }

    #[cfg(test)]
    pub(super) fn debug_state() -> Result<(usize, thread::ThreadId), String> {
        let tx = sender()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WakeCmd::DebugState(reply_tx))
            .map_err(|_| "nb-wake-lock thread disconnected".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "nb-wake-lock thread dropped reply".to_string())
    }
}

/// 平台无关引用计数防休眠状态机（macOS `keepawake` 与跨平台单测共用）：
/// - `acquire`：`ref_count == 0` 时调用 `create()` 建立防休眠守卫并置 `ref_count = 1`；
///   若已持有守卫则仅递增 `ref_count`（`saturating_add(1)`），不重复申请系统句柄。
/// - `release`：`ref_count == 0` 时幂等返回 `true`；否则递减并在归零时释放 `guard`。
#[cfg(any(target_os = "macos", test))]
struct WakeRefCounter<G> {
    guard: Option<G>,
    ref_count: usize,
}

#[cfg(any(target_os = "macos", test))]
impl<G> WakeRefCounter<G> {
    const fn new() -> Self {
        Self {
            guard: None,
            ref_count: 0,
        }
    }

    fn acquire<E>(&mut self, create: impl FnOnce() -> Result<G, E>) -> Result<bool, E> {
        if self.ref_count == 0 {
            let guard = create()?;
            self.guard = Some(guard);
            self.ref_count = 1;
        } else {
            self.ref_count = self.ref_count.saturating_add(1);
        }
        Ok(true)
    }

    fn release(&mut self) -> bool {
        if self.ref_count == 0 {
            return true;
        }
        self.ref_count -= 1;
        if self.ref_count == 0 {
            self.guard = None;
        }
        true
    }

    #[cfg(test)]
    fn ref_count(&self) -> usize {
        self.ref_count
    }

    #[cfg(test)]
    fn is_active(&self) -> bool {
        self.guard.is_some()
    }
}

/// macOS 防休眠句柄与引用计数（keepawake crate；App Nap 节流防护，与 Windows 对称）。
#[cfg(target_os = "macos")]
static MACOS_WAKE_LOCK: Mutex<WakeRefCounter<keepawake::KeepAwake>> =
    Mutex::new(WakeRefCounter::new());

/// Acquire a wake lock so the OS will not sleep while a long task runs.
///
/// Returns `true` on Windows/macOS when the state was applied, `false` on
/// other targets (no-op).
#[tauri::command]
pub async fn acquire_wake_lock() -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("acquire_wake_lock", async move {
        crate::app_lock::require_unlocked_async().await?;
        #[cfg(target_os = "windows")]
        {
            tokio::task::spawn_blocking(win_wake::acquire)
                .await
                .map_err(|e| format!("wake-lock acquire join error: {e}"))?
        }
        #[cfg(target_os = "macos")]
        {
            let mut state = MACOS_WAKE_LOCK
                .lock()
                .map_err(|_| "wake-lock mutex poisoned".to_string())?;
            state.acquire(|| {
                keepawake::Builder::default()
                    .display(true)
                    .idle(true)
                    .sleep(false)
                    .reason("Niko Buddy 正在执行长任务")
                    .app_name("Niko Buddy")
                    .app_reverse_domain("com.niko-buddy.app")
                    .create()
                    .map_err(|error| format!("无法启用写作防休眠：{error}"))
            })
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Ok(false)
        }
    })
    .await
}

/// Release the wake lock, allowing the OS to sleep again.
///
/// Must be called once for every successful `acquire_wake_lock` to avoid
/// permanently keeping the machine awake.
#[tauri::command]
pub async fn release_wake_lock() -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("release_wake_lock", async move {
        crate::app_lock::require_unlocked_async().await?;
        #[cfg(target_os = "windows")]
        {
            tokio::task::spawn_blocking(win_wake::release)
                .await
                .map_err(|e| format!("wake-lock release join error: {e}"))?
        }
        #[cfg(target_os = "macos")]
        {
            let mut state = MACOS_WAKE_LOCK
                .lock()
                .map_err(|_| "wake-lock mutex poisoned".to_string())?;
            Ok(state.release())
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Ok(false)
        }
    })
    .await
}

// ── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "power_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "power_w3b_tests.rs"]
mod w3b_tests;
