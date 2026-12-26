// SPDX-License-Identifier: MIT
// Clean-Room Team B implementation of PIL-4 Sensitive Clipboard 30s Auto-Clear Guard.
// Backported one-way (MIT -> GPL-3.0-only) from niko-buddy-clean (Option C KPI-C2B-02).

//! Sensitive clipboard manager with 30-second automatic clearing and SHA-256 fingerprint
//! verification so unrelated user clipboard copies are never clobbered.
//!
//! Security properties:
//! - Plaintext sensitive data is NEVER retained in Rust guard state; only its SHA-256 digest is kept.
//! - OS clipboard writes pipe bytes via stdin (never process command-line arguments).
//! - Scheduled 30s auto-clear checks both monotonic generation counter AND current clipboard
//!   SHA-256 digest before clearing.
//! - Synchronous `clear_sensitive_sync()` clears any lingering sensitive clipboard on app exit.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const SENSITIVE_CLIPBOARD_TTL_MS: u64 = 30_000;
const MIN_CLIPBOARD_TTL_MS: u64 = 20;
const MAX_CLIPBOARD_TTL_MS: u64 = 300_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardGuardStatus {
    pub has_active_sensitive_entry: bool,
    pub ttl_ms: u64,
    pub expires_at_ms: Option<i64>,
    pub cleared_count: u64,
}

/// Abstract OS clipboard adapter (mockable in unit/integration tests without mutating host clipboard).
pub trait ClipboardOps: Send + Sync {
    fn read_text(&self) -> Result<String, String>;
    fn write_text(&self, text: &str) -> Result<(), String>;
    fn clear(&self) -> Result<(), String>;
}

pub struct OsClipboardOps;

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

impl ClipboardOps for OsClipboardOps {
    fn read_text(&self) -> Result<String, String> {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("powershell");
            apply_no_window(&mut cmd);
            let out = cmd
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Get-Clipboard -Raw -ErrorAction SilentlyContinue",
                ])
                .output()
                .map_err(|e| format!("CLIPBOARD_READ_ERROR: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout)
                .trim_end_matches(&['\r', '\n'][..])
                .to_string())
        }
        #[cfg(target_os = "macos")]
        {
            let out = Command::new("pbpaste")
                .output()
                .map_err(|e| format!("CLIPBOARD_READ_ERROR: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            for (bin, args) in [
                ("wl-paste", &["-n"][..]),
                ("xclip", &["-selection", "clipboard", "-o"][..]),
                ("xsel", &["--clipboard", "--output"][..]),
            ] {
                if let Ok(out) = Command::new(bin).args(args).output() {
                    if out.status.success() {
                        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
                    }
                }
            }
            Err("CLIPBOARD_UNAVAILABLE: no supported Linux clipboard utility found".to_string())
        }
    }

    fn write_text(&self, text: &str) -> Result<(), String> {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("clip");
            apply_no_window(&mut cmd);
            let mut child = cmd
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("CLIPBOARD_WRITE_ERROR: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(text.as_bytes())
                    .map_err(|e| format!("CLIPBOARD_WRITE_PIPE_ERROR: {e}"))?;
            }
            let status = child
                .wait()
                .map_err(|e| format!("CLIPBOARD_WAIT_ERROR: {e}"))?;
            if !status.success() {
                return Err("CLIPBOARD_WRITE_FAILED: clip exited with non-zero status".to_string());
            }
            Ok(())
        }
        #[cfg(target_os = "macos")]
        {
            let mut child = Command::new("pbcopy")
                .stdin(Stdio::piped())
                .spawn()
                .map_err(|e| format!("CLIPBOARD_WRITE_ERROR: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(text.as_bytes())
                    .map_err(|e| format!("CLIPBOARD_WRITE_PIPE_ERROR: {e}"))?;
            }
            let status = child
                .wait()
                .map_err(|e| format!("CLIPBOARD_WAIT_ERROR: {e}"))?;
            if !status.success() {
                return Err("CLIPBOARD_WRITE_FAILED: pbcopy failed".to_string());
            }
            Ok(())
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            for (bin, args) in [
                ("wl-copy", &[][..]),
                ("xclip", &["-selection", "clipboard"][..]),
                ("xsel", &["--clipboard", "--input"][..]),
            ] {
                if let Ok(mut child) = Command::new(bin).args(args).stdin(Stdio::piped()).spawn() {
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(text.as_bytes());
                    }
                    if let Ok(st) = child.wait() {
                        if st.success() {
                            return Ok(());
                        }
                    }
                }
            }
            Err("CLIPBOARD_UNAVAILABLE: no supported Linux clipboard utility found".to_string())
        }
    }

    fn clear(&self) -> Result<(), String> {
        self.write_text("")
    }
}

fn sha256_hex(text: &str) -> String {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    hex::encode(h.finalize())
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Default)]
struct GuardInner {
    generation: u64,
    expected_sha256: Option<String>,
    expires_at_ms: Option<i64>,
    cleared_count: u64,
}

#[derive(Clone)]
pub struct SensitiveClipboardManager {
    ops: Arc<dyn ClipboardOps>,
    inner: Arc<Mutex<GuardInner>>,
}

impl SensitiveClipboardManager {
    pub fn with_ops(ops: Arc<dyn ClipboardOps>) -> Self {
        Self {
            ops,
            inner: Arc::new(Mutex::new(GuardInner::default())),
        }
    }

    /// Copies sensitive text to clipboard and schedules auto-clear after `ttl_ms` (default 30s).
    pub fn copy_sensitive(
        &self,
        text: &str,
        ttl_ms: Option<u64>,
    ) -> Result<ClipboardGuardStatus, String> {
        if text.is_empty() {
            return Err("CLIPBOARD_EMPTY_SECRET: refusing to copy empty sensitive value".into());
        }
        let ttl = ttl_ms
            .unwrap_or(SENSITIVE_CLIPBOARD_TTL_MS)
            .clamp(MIN_CLIPBOARD_TTL_MS, MAX_CLIPBOARD_TTL_MS);
        self.ops.write_text(text)?;

        let digest = sha256_hex(text);
        let expires_at = now_unix_ms().saturating_add(ttl as i64);
        let (gen, cleared_count) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.generation = guard.generation.saturating_add(1);
            guard.expected_sha256 = Some(digest);
            guard.expires_at_ms = Some(expires_at);
            (guard.generation, guard.cleared_count)
        };

        let mgr = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ttl));
            let _ = mgr.clear_if_matching(Some(gen));
        });

        Ok(ClipboardGuardStatus {
            has_active_sensitive_entry: true,
            ttl_ms: ttl,
            expires_at_ms: Some(expires_at),
            cleared_count,
        })
    }

    /// Clears the clipboard ONLY if its current SHA-256 fingerprint still matches our tracked
    /// sensitive entry (and optional generation matches), avoiding clobbering user copies.
    pub fn clear_if_matching(&self, expected_generation: Option<u64>) -> Result<bool, String> {
        let expected_hash = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(target_gen) = expected_generation {
                if guard.generation != target_gen {
                    return Ok(false);
                }
            }
            match guard.expected_sha256.clone() {
                Some(h) => h,
                None => return Ok(false),
            }
        };

        let current = self.ops.read_text().unwrap_or_default();
        let mut did_clear = false;
        if !current.is_empty() && sha256_hex(&current) == expected_hash {
            self.ops.clear()?;
            did_clear = true;
        }

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if expected_generation.is_none() || expected_generation == Some(guard.generation) {
            guard.expected_sha256 = None;
            guard.expires_at_ms = None;
            if did_clear {
                guard.cleared_count = guard.cleared_count.saturating_add(1);
            }
        }
        Ok(did_clear)
    }

    pub fn status(&self) -> ClipboardGuardStatus {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        ClipboardGuardStatus {
            has_active_sensitive_entry: guard.expected_sha256.is_some(),
            ttl_ms: SENSITIVE_CLIPBOARD_TTL_MS,
            expires_at_ms: guard.expires_at_ms,
            cleared_count: guard.cleared_count,
        }
    }
}

static GLOBAL_CLIPBOARD_GUARD: OnceLock<SensitiveClipboardManager> = OnceLock::new();

pub fn global_clipboard_guard() -> &'static SensitiveClipboardManager {
    GLOBAL_CLIPBOARD_GUARD
        .get_or_init(|| SensitiveClipboardManager::with_ops(Arc::new(OsClipboardOps)))
}

/// Synchronously clears any lingering tracked sensitive clipboard entry on app exit.
pub fn clear_sensitive_sync() {
    let _ = global_clipboard_guard().clear_if_matching(None);
}

#[tauri::command]
pub async fn clipboard_copy_sensitive(
    text: String,
    ttl_ms: Option<u64>,
) -> Result<ClipboardGuardStatus, String> {
    crate::panic_guard::run_guarded_async("clipboard_copy_sensitive", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(move || {
            global_clipboard_guard().copy_sensitive(&text, ttl_ms)
        })
        .await
        .map_err(|_| "CLIPBOARD_TASK_ERROR: background clipboard task failed".to_string())?
    })
    .await
}

#[tauri::command]
pub async fn clipboard_clear_sensitive_now() -> Result<bool, String> {
    crate::panic_guard::run_guarded_async("clipboard_clear_sensitive_now", async move {
        crate::app_lock::require_unlocked_async().await?;
        tauri::async_runtime::spawn_blocking(|| global_clipboard_guard().clear_if_matching(None))
            .await
            .map_err(|_| "CLIPBOARD_TASK_ERROR: background clipboard clear failed".to_string())?
    })
    .await
}

#[tauri::command]
pub async fn clipboard_guard_status() -> Result<ClipboardGuardStatus, String> {
    crate::panic_guard::run_guarded_async("clipboard_guard_status", async move {
        crate::app_lock::require_unlocked_async().await?;
        Ok(global_clipboard_guard().status())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct MemoryClipboard {
        buf: Mutex<String>,
    }

    impl MemoryClipboard {
        fn current(&self) -> String {
            self.buf.lock().unwrap().clone()
        }
        fn overwrite(&self, val: &str) {
            *self.buf.lock().unwrap() = val.to_string();
        }
    }

    impl ClipboardOps for MemoryClipboard {
        fn read_text(&self) -> Result<String, String> {
            Ok(self.current())
        }
        fn write_text(&self, text: &str) -> Result<(), String> {
            self.overwrite(text);
            Ok(())
        }
        fn clear(&self) -> Result<(), String> {
            self.overwrite("");
            Ok(())
        }
    }

    #[test]
    fn sensitive_clipboard_auto_clears_and_respects_user_overwrites() {
        let mem = Arc::new(MemoryClipboard::default());
        let mgr = SensitiveClipboardManager::with_ops(mem.clone());

        // 1. Auto-clear after TTL when clipboard still holds the secret
        let st = mgr.copy_sensitive("sk-top-secret-token", Some(40)).unwrap();
        assert!(st.has_active_sensitive_entry);
        assert_eq!(mem.current(), "sk-top-secret-token");
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(
            mem.current(),
            "",
            "sensitive secret must auto-clear after TTL"
        );
        assert!(!mgr.status().has_active_sensitive_entry);
        assert_eq!(mgr.status().cleared_count, 1);

        // 2. If user overwrote clipboard with normal text before TTL, guard must NOT clobber it
        mgr.copy_sensitive("sk-another-secret", Some(50)).unwrap();
        mem.overwrite("normal novel paragraph");
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(
            mem.current(),
            "normal novel paragraph",
            "user clipboard content must never be clobbered"
        );
    }

    #[tokio::test]
    async fn sensitive_clipboard_guards_empty_secret_stale_generation_and_ipc_facades() {
        let _lock = crate::tauri_test_harness::global_test_serial_async().await;
        crate::app_lock::__set_unlocked_for_test(true);
        let mem = Arc::new(MemoryClipboard::default());
        let mgr = SensitiveClipboardManager::with_ops(mem);

        assert!(mgr
            .copy_sensitive("", None)
            .unwrap_err()
            .contains("CLIPBOARD_EMPTY_SECRET"));
        assert!(!mgr.clear_if_matching(None).unwrap());
        let _ = mgr.copy_sensitive("secret-v1", Some(200)).unwrap();
        assert!(!mgr.clear_if_matching(Some(999_999)).unwrap());
        assert!(mgr.clear_if_matching(None).unwrap());

        clear_sensitive_sync();
        let st = clipboard_guard_status().await.unwrap();
        assert_eq!(st.ttl_ms, SENSITIVE_CLIPBOARD_TTL_MS);
        let cleared = clipboard_clear_sensitive_now().await.unwrap();
        assert!(!cleared);
        assert!(clipboard_copy_sensitive(String::new(), None)
            .await
            .unwrap_err()
            .contains("CLIPBOARD_EMPTY_SECRET"));
        crate::app_lock::__set_unlocked_for_test(false);
    }
}
