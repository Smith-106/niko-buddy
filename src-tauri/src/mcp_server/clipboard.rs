// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! OS 剪贴板敏感凭据直写辅助模块（用于 `mcp_server_copy_token` 零 WebView 暴露复制）。
//!
//! 安全不变量：
//! - 明文 Bearer Token 仅在 Rust 进程内短生命周期流转并立即写零（`write_volatile`）；
//! - 错误信息与日志绝不包含明文内容；
//! - Windows 下额外设置 `ExcludeClipboardContentFromMonitorProcessing`、
//!   `CanIncludeInClipboardHistory = 0`、`CanUploadToCloudClipboard = 0`，避免进入系统剪贴板历史或云剪贴板同步；
//! - macOS / Linux 下一律通过 `stdin` 管道传给剪贴板工具（绝不通过命令行参数传递）；
//! - 写入成功后记录 SHA-256 指纹并在 45 秒后、应用锁屏或进程退出时仅在剪贴板内容仍匹配该指纹时安全清空。

use crate::err_ctx::{lock_recover, ResultCtxExt};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use subtle::ConstantTimeEq;

#[derive(Clone, Copy)]
struct ClipboardSecretRecord {
    sha256: [u8; 32],
    generation: u64,
}

static LAST_CLIPBOARD_SECRET: std::sync::Mutex<Option<ClipboardSecretRecord>> =
    std::sync::Mutex::new(None);
static CLIPBOARD_SECRET_GEN: AtomicU64 = AtomicU64::new(0);
const CLIPBOARD_AUTO_CLEAR_TTL: Duration = Duration::from_secs(45);
const MAX_CLIPBOARD_INSPECT_BYTES: usize = 256 * 1024;

#[cfg(test)]
type ClipboardHook = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

#[cfg(test)]
static TEST_CLIPBOARD_HOOK: std::sync::Mutex<Option<ClipboardHook>> = std::sync::Mutex::new(None);

fn hash_secret(secret: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    hasher.finalize().into()
}

fn record_last_clipboard_secret(secret: &str) -> ClipboardSecretRecord {
    let rec = ClipboardSecretRecord {
        sha256: hash_secret(secret),
        generation: CLIPBOARD_SECRET_GEN.fetch_add(1, Ordering::AcqRel) + 1,
    };
    let mut slot = lock_recover(&LAST_CLIPBOARD_SECRET);
    *slot = Some(rec);
    rec
}

fn clear_recorded_secret_if_generation(generation: u64) {
    let mut slot = lock_recover(&LAST_CLIPBOARD_SECRET);
    if slot.is_some_and(|rec| rec.generation == generation) {
        *slot = None;
    }
}

fn clear_if_matching_with(
    expected_generation: Option<u64>,
    clear_if_hash_matches: fn([u8; 32]) -> bool,
) -> bool {
    let current_rec = *lock_recover(&LAST_CLIPBOARD_SECRET);
    let Some(rec) = current_rec else {
        return false;
    };
    if let Some(expected_gen) = expected_generation {
        if rec.generation != expected_gen {
            return false;
        }
    }
    let cleared = clear_if_hash_matches(rec.sha256);
    clear_recorded_secret_if_generation(rec.generation);
    cleared
}

fn schedule_secret_auto_clear_with_ttl(secret: &str, ttl: Duration) {
    let rec = record_last_clipboard_secret(secret);
    let _ = std::thread::Builder::new()
        .name("nb-clip-clear".to_string())
        .spawn(move || {
            std::thread::sleep(ttl);
            let _ =
                clear_if_matching_with(Some(rec.generation), clear_os_clipboard_if_hash_matches);
        });
}

fn schedule_secret_auto_clear(secret: &str) {
    schedule_secret_auto_clear_with_ttl(secret, CLIPBOARD_AUTO_CLEAR_TTL);
}

/// 若系统剪贴板当前文本仍匹配最近一次写入的敏感凭据指纹，则安全清空；否则不干扰用户已复制的其它内容。
pub(crate) fn clear_clipboard_if_matches_last_secret() {
    let _ = clear_if_matching_with(None, clear_os_clipboard_if_hash_matches);
}

/// 显式清零一段 UTF-16 缓冲（带 compiler fence 防止编译器死存储消除）。
#[cfg(any(target_os = "windows", test))]
pub(super) fn zeroize_u16_slice(buf: &mut [u16]) {
    for slot in buf.iter_mut() {
        // SAFETY: `slot` 是有效可写引用，逐元素 volatile 置零避免死存储消除。
        unsafe {
            std::ptr::write_volatile(slot, 0u16);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// 显式清零一段字节缓冲（带 compiler fence 防止编译器死存储消除）。
pub(super) fn zeroize_bytes(buf: &mut [u8]) {
    for slot in buf.iter_mut() {
        // SAFETY: `slot` 是有效可写引用，逐字节 volatile 置零避免死存储消除。
        unsafe {
            std::ptr::write_volatile(slot, 0u8);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// 显式清零并清空 `String` 底层内存。
pub(super) fn zeroize_string(secret: &mut String) {
    // SAFETY: 将字节全部写零后立即清空长度，维持合法 UTF-8 不变量。
    unsafe {
        zeroize_bytes(secret.as_bytes_mut());
    }
    secret.clear();
}

/// 将敏感字符串直接写入操作系统剪贴板。空或纯空白字符串 fail-closed 拒绝。
pub(super) fn write_secret_to_clipboard(secret: &str) -> Result<(), String> {
    if secret.trim().is_empty() {
        return Err("[mcp_server] refusing to copy empty bearer token to clipboard".to_string());
    }

    #[cfg(test)]
    {
        let guard = lock_recover(&TEST_CLIPBOARD_HOOK);
        if let Some(hook) = guard.as_ref() {
            return hook(secret);
        }
    }

    write_secret_to_os_clipboard(secret)?;
    schedule_secret_auto_clear(secret);
    Ok(())
}

#[cfg(target_os = "windows")]
fn encode_utf16_nul(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0u16)).collect()
}

#[cfg(target_os = "windows")]
struct WindowsClipboardGuard;

#[cfg(target_os = "windows")]
impl Drop for WindowsClipboardGuard {
    fn drop(&mut self) {
        // SAFETY: 仅在 `OpenClipboard` 成功获取剪贴板锁后构造该守卫，离开作用域必释放锁。
        unsafe {
            let _ = windows::Win32::System::DataExchange::CloseClipboard();
        }
    }
}

#[cfg(target_os = "windows")]
fn open_windows_clipboard_with_retry() -> Result<WindowsClipboardGuard, String> {
    use windows::Win32::System::DataExchange::OpenClipboard;
    const OPEN_MAX_ATTEMPTS: usize = 6;
    const OPEN_RETRY_DELAY_MS: u64 = 15;
    let mut last_err = String::new();
    for attempt in 0..OPEN_MAX_ATTEMPTS {
        // SAFETY: 传入 `None` 表示当前任务关联窗口打开剪贴板；短重试避免偶发占用失败。
        match unsafe { OpenClipboard(None) } {
            Ok(()) => return Ok(WindowsClipboardGuard),
            Err(err) => {
                last_err = err.to_string();
                if attempt + 1 < OPEN_MAX_ATTEMPTS {
                    std::thread::sleep(Duration::from_millis(OPEN_RETRY_DELAY_MS));
                }
            }
        }
    }
    Err(format!(
        "Failed to open Windows clipboard after retries: {last_err}"
    ))
}

#[cfg(target_os = "windows")]
fn clear_os_clipboard_if_hash_matches(expected_hash: [u8; 32]) -> bool {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::DataExchange::{EmptyClipboard, GetClipboardData};
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;
    let Ok(_guard) = open_windows_clipboard_with_retry() else {
        return false;
    };
    // SAFETY: 当前持有剪贴板打开锁；读取 `CF_UNICODETEXT` 全局句柄并校验大小边界。
    let Ok(handle) = (unsafe { GetClipboardData(CF_UNICODETEXT) }) else {
        return false;
    };
    let hglobal = HGLOBAL(handle.0);
    // SAFETY: `hglobal` 由系统剪贴板返回，在持锁期间有效。
    let byte_size = unsafe { GlobalSize(hglobal) };
    if byte_size == 0 || byte_size > MAX_CLIPBOARD_INSPECT_BYTES {
        return false;
    }
    // SAFETY: 锁住系统剪贴板内存以只读复制 UTF-16 文本，随后立即解锁。
    let ptr = unsafe { GlobalLock(hglobal) } as *const u16;
    if ptr.is_null() {
        return false;
    }
    let max_u16 = byte_size / std::mem::size_of::<u16>();
    let slice = unsafe { std::slice::from_raw_parts(ptr, max_u16) };
    let nul_pos = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let mut text = String::from_utf16_lossy(&slice[..nul_pos]);
    unsafe {
        let _ = GlobalUnlock(hglobal);
    }
    let current_hash = hash_secret(&text);
    zeroize_string(&mut text);
    if bool::from(current_hash.ct_eq(&expected_hash)) {
        // SAFETY: 仍持有同一剪贴板打开锁，无 TOCTOU 窗口，安全清空。
        return unsafe { EmptyClipboard() }.is_ok();
    }
    false
}

#[cfg(target_os = "windows")]
fn write_secret_to_os_clipboard(secret: &str) -> Result<(), String> {
    use std::ptr::copy_nonoverlapping;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        EmptyClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT: u32 = 13;

    fn alloc_and_fill_global(bytes: &[u8]) -> Result<HGLOBAL, String> {
        // SAFETY: `GlobalAlloc(GMEM_MOVEABLE, bytes.len())` 分配可移动堆块供剪贴板接管。
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }
            .ctx("Failed to allocate Windows clipboard memory")?;
        // SAFETY: `hmem` 刚由 `GlobalAlloc` 成功分配。
        let ptr = unsafe { GlobalLock(hmem) } as *mut u8;
        if ptr.is_null() {
            // SAFETY: 未移交系统前锁失败必须释放 `hmem`。
            unsafe {
                let _ = GlobalFree(Some(hmem));
            }
            return Err("Failed to lock Windows clipboard memory".to_string());
        }
        // SAFETY: `ptr` 指向至少 `bytes.len()` 字节的有效已锁内存，`bytes` 与其不重叠。
        unsafe {
            copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            let _ = GlobalUnlock(hmem);
        }
        Ok(hmem)
    }

    fn zeroize_and_free_global(hmem: HGLOBAL, byte_len: usize) {
        // SAFETY: 仅在 `SetClipboardData` 失败（系统未接管 `hmem`）时清零并释放。
        unsafe {
            let ptr = GlobalLock(hmem) as *mut u8;
            if !ptr.is_null() {
                let slice = std::slice::from_raw_parts_mut(ptr, byte_len);
                zeroize_bytes(slice);
                let _ = GlobalUnlock(hmem);
            }
            let _ = GlobalFree(Some(hmem));
        }
    }

    fn set_exclusion_dword_format(format_name: &str) {
        let wide_name = encode_utf16_nul(format_name);
        // SAFETY: `wide_name` 以 NUL 结尾且在调用期间存活。
        let format_id = unsafe { RegisterClipboardFormatW(PCWSTR(wide_name.as_ptr())) };
        if format_id == 0 {
            log::debug!("[mcp_server] RegisterClipboardFormatW returned 0 for {format_name}");
            return;
        }
        let zero_dword = 0u32.to_le_bytes();
        let Ok(hmem) = alloc_and_fill_global(&zero_dword) else {
            return;
        };
        // SAFETY: 当前持有剪贴板打开锁；成功则系统接管 `hmem`，失败则自行释放。
        if unsafe { SetClipboardData(format_id, Some(HANDLE(hmem.0))) }.is_err() {
            unsafe {
                let _ = GlobalFree(Some(hmem));
            }
        }
    }

    let _guard = open_windows_clipboard_with_retry()?;

    // SAFETY: 已打开剪贴板；清空旧内容后再写入新数据。
    unsafe { EmptyClipboard() }.ctx("Failed to empty Windows clipboard")?;

    let mut utf16 = encode_utf16_nul(secret);
    let byte_len = utf16.len() * std::mem::size_of::<u16>();
    let raw_bytes: &[u8] =
        // SAFETY: `utf16` 为连续 `u16` 切片，按只读字节视图读取其完整底层内存。
        unsafe { std::slice::from_raw_parts(utf16.as_ptr().cast::<u8>(), byte_len) };
    let alloc_res = alloc_and_fill_global(raw_bytes);
    zeroize_u16_slice(&mut utf16);
    let hmem = alloc_res?;

    // SAFETY: 当前持有剪贴板锁，`hmem` 含合法 NUL 结尾 UTF-16LE 文本。
    if let Err(err) = unsafe { SetClipboardData(CF_UNICODETEXT, Some(HANDLE(hmem.0))) } {
        zeroize_and_free_global(hmem, byte_len);
        return Err(format!("Failed to write Windows clipboard data: {err}"));
    }

    // 最佳努力标记：通知 Windows 10/11 不将该 Bearer Token 记入剪贴板历史或上传云剪贴板。
    for format_name in [
        "ExcludeClipboardContentFromMonitorProcessing",
        "CanIncludeInClipboardHistory",
        "CanUploadToCloudClipboard",
    ] {
        set_exclusion_dword_format(format_name);
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn clear_os_clipboard_if_hash_matches(expected_hash: [u8; 32]) -> bool {
    let Some(mut text) = read_clipboard_from_command("pbpaste", &[]) else {
        return false;
    };
    let matched = bool::from(hash_secret(&text).ct_eq(&expected_hash));
    zeroize_string(&mut text);
    matched && pipe_secret_to_command("pbcopy", &[], "").is_ok()
}

#[cfg(target_os = "macos")]
fn write_secret_to_os_clipboard(secret: &str) -> Result<(), String> {
    pipe_secret_to_command("pbcopy", &[], secret)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn clear_os_clipboard_if_hash_matches(expected_hash: [u8; 32]) -> bool {
    let mut read_candidates: Vec<(&str, &[&str])> = Vec::new();
    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        read_candidates.push(("wl-paste", &["--no-newline"]));
    }
    read_candidates.push(("xclip", &["-selection", "clipboard", "-o"]));
    read_candidates.push(("xsel", &["--clipboard", "--output"]));

    let mut matched = false;
    for (prog, args) in read_candidates {
        if let Some(mut text) = read_clipboard_from_command(prog, args) {
            matched = bool::from(hash_secret(&text).ct_eq(&expected_hash));
            zeroize_string(&mut text);
            break;
        }
    }
    if !matched {
        return false;
    }
    if std::env::var_os("WAYLAND_DISPLAY").is_some()
        && std::process::Command::new("wl-copy")
            .arg("--clear")
            .status()
            .is_ok_and(|s| s.success())
    {
        return true;
    }
    pipe_secret_to_command("xclip", &["-selection", "clipboard"], "").is_ok()
        || pipe_secret_to_command("xsel", &["--clipboard", "--input"], "").is_ok()
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn write_secret_to_os_clipboard(secret: &str) -> Result<(), String> {
    let mut candidates: Vec<(&str, &[&str])> = Vec::new();
    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        candidates.push(("wl-copy", &[]));
    }
    candidates.push(("xclip", &["-selection", "clipboard"]));
    candidates.push(("xsel", &["--clipboard", "--input"]));

    let mut last_err = "no supported clipboard utility (wl-copy/xclip/xsel) found".to_string();
    for (program, args) in candidates {
        match pipe_secret_to_command(program, args, secret) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = err,
        }
    }
    Err(format!("Failed to write Linux clipboard: {last_err}"))
}

#[cfg(not(target_os = "windows"))]
fn read_clipboard_from_command(program: &str, args: &[&str]) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut buf = Vec::new();
    let read_ok = if let Some(stdout) = child.stdout.take() {
        stdout
            .take((MAX_CLIPBOARD_INSPECT_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .is_ok()
    } else {
        false
    };
    let status = child.wait().ok()?;
    if !read_ok || !status.success() || buf.len() > MAX_CLIPBOARD_INSPECT_BYTES {
        zeroize_bytes(&mut buf);
        return None;
    }
    match String::from_utf8(buf) {
        Ok(s) => Some(s),
        Err(err) => {
            let mut raw = err.into_bytes();
            zeroize_bytes(&mut raw);
            None
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn pipe_secret_to_command(program: &str, args: &[&str], secret: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ctx_fmt(format_args!("Failed to spawn clipboard helper `{program}`"))?;

    let write_res = if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(secret.as_bytes())
            .ctx_fmt(format_args!("Failed to write secret to `{program}` stdin"))
    } else {
        Ok(())
    };
    if let Err(err) = write_res {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }
    let status = child
        .wait()
        .ctx_fmt(format_args!("Failed to wait for `{program}`"))?;
    if !status.success() {
        return Err(format!("Clipboard helper `{program}` exited with {status}"));
    }
    Ok(())
}

#[cfg(test)]
pub(super) struct TestClipboardGuard;

#[cfg(test)]
impl TestClipboardGuard {
    pub(super) fn install(
        hook: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        let mut guard = lock_recover(&TEST_CLIPBOARD_HOOK);
        *guard = Some(Box::new(hook));
        Self
    }
}

#[cfg(test)]
impl Drop for TestClipboardGuard {
    fn drop(&mut self) {
        let mut guard = lock_recover(&TEST_CLIPBOARD_HOOK);
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn rejects_empty_or_whitespace_secret() {
        assert!(write_secret_to_clipboard("").is_err());
        assert!(write_secret_to_clipboard("   \t\n").is_err());
    }

    #[test]
    fn zeroize_helpers_wipe_buffers() {
        let mut u16_buf = vec![0x0041u16, 0x0042, 0x0043, 0x0000];
        zeroize_u16_slice(&mut u16_buf);
        assert!(u16_buf.iter().all(|&c| c == 0));

        let mut bytes = b"secret-token-value".to_vec();
        zeroize_bytes(&mut bytes);
        assert!(bytes.iter().all(|&b| b == 0));

        let mut s = "bearer-secret-12345".to_string();
        zeroize_string(&mut s);
        assert!(s.is_empty());
    }

    #[test]
    fn test_hook_captures_secret_and_propagates_error_without_touching_os_clipboard() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured);
        {
            let _guard = TestClipboardGuard::install(move |secret| {
                captured_clone
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(secret.to_string());
                Ok(())
            });
            write_secret_to_clipboard("tok-abc-123").expect("hook capture succeeds");
        }
        assert_eq!(
            captured
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_slice(),
            &["tok-abc-123".to_string()]
        );

        {
            let _guard = TestClipboardGuard::install(|_| Err("simulated clipboard error".into()));
            let err =
                write_secret_to_clipboard("tok-xyz-789").expect_err("hook error must propagate");
            assert!(err.contains("simulated clipboard error"));
            assert!(!err.contains("tok-xyz-789"));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn encode_utf16_nul_appends_null_terminator() {
        let encoded = encode_utf16_nul("ab");
        assert_eq!(encoded, vec![b'a' as u16, b'b' as u16, 0u16]);
    }

    #[test]
    fn hash_guarded_clipboard_clear_respects_generation_and_non_matching_content() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let rec1 = record_last_clipboard_secret("secret-v1");
        let rec2 = record_last_clipboard_secret("secret-v2");

        // Stale timer generation must not touch clipboard or clear newer record.
        let stale_cleared = clear_if_matching_with(Some(rec1.generation), |_| true);
        assert!(!stale_cleared);

        // Current generation with non-matching clipboard text leaves clipboard intact and clears record.
        let mismatch = clear_if_matching_with(Some(rec2.generation), |expected| {
            bool::from(hash_secret("user-copied-something-else").ct_eq(&expected))
        });
        assert!(!mismatch);
        assert!(!clear_if_matching_with(None, |_| true));

        // Immediate clear (lock/exit) clears when hash matches.
        let _rec3 = record_last_clipboard_secret("secret-v3");
        let matched = clear_if_matching_with(None, |expected| {
            bool::from(hash_secret("secret-v3").ct_eq(&expected))
        });
        assert!(matched);
        // Second call is idempotent no-op.
        assert!(!clear_if_matching_with(None, |_| true));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn linux_clipboard_command_helpers_and_fallbacks_cover_all_paths() {
        use std::os::unix::fs::PermissionsExt;

        struct EnvRestore {
            path: Option<std::ffi::OsString>,
            wayland: Option<std::ffi::OsString>,
            dir: std::path::PathBuf,
        }
        impl Drop for EnvRestore {
            fn drop(&mut self) {
                match self.path.take() {
                    Some(v) => std::env::set_var("PATH", v),
                    None => std::env::remove_var("PATH"),
                }
                match self.wayland.take() {
                    Some(v) => std::env::set_var("WAYLAND_DISPLAY", v),
                    None => std::env::remove_var("WAYLAND_DISPLAY"),
                }
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }

        let _serial = crate::tauri_test_harness::global_test_serial();
        let bin_dir = std::env::temp_dir().join(format!(
            "nb-clip-linux-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&bin_dir).expect("create fake bin dir");
        let store_file = bin_dir.join("clipboard.txt");
        let _restore = EnvRestore {
            path: std::env::var_os("PATH"),
            wayland: std::env::var_os("WAYLAND_DISPLAY"),
            dir: bin_dir.clone(),
        };

        let write_script = |name: &str, body: &str| {
            let p = bin_dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).expect("write mock script");
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).expect("chmod +x");
        };

        // 1. Direct read_clipboard_from_command edge cases
        assert_eq!(
            read_clipboard_from_command("sh", &["-c", "printf 'hello-tok'"]).as_deref(),
            Some("hello-tok")
        );
        assert_eq!(read_clipboard_from_command("sh", &["-c", "exit 1"]), None);
        assert_eq!(
            read_clipboard_from_command("sh", &["-c", "printf '\\377\\376'"]),
            None
        );
        assert_eq!(
            read_clipboard_from_command(
                "sh",
                &[
                    "-c",
                    "dd if=/dev/zero bs=1024 count=260 2>/dev/null | tr '\\0' 'a'"
                ]
            ),
            None
        );
        assert_eq!(
            read_clipboard_from_command("nb-nonexistent-clipboard-helper-xyz", &[]),
            None
        );

        // 2. Direct pipe_secret_to_command edge cases (including EPIPE broken stdin)
        assert!(pipe_secret_to_command("sh", &["-c", "cat >/dev/null"], "tok-1").is_ok());
        assert!(pipe_secret_to_command("sh", &["-c", "exit 3"], "tok-1").is_err());
        let big_payload = "x".repeat(256 * 1024);
        assert!(pipe_secret_to_command("sh", &["-c", "exec <&-; exit 0"], &big_payload).is_err());
        assert!(pipe_secret_to_command("nb-nonexistent-clipboard-helper-xyz", &[], "tok").is_err());

        // 3. Empty PATH -> write_secret_to_os_clipboard fails and clear returns false
        std::env::set_var("PATH", bin_dir.to_string_lossy().as_ref());
        std::env::remove_var("WAYLAND_DISPLAY");
        assert!(write_secret_to_os_clipboard("tok-none").is_err());
        assert!(!clear_os_clipboard_if_hash_matches(hash_secret("tok-none")));

        // 4. xclip succeeds on write & clear (hash mismatch -> false, hash match -> true)
        write_script(
            "xclip",
            &format!(
                "for a in \"$@\"; do if [ \"$a\" = \"-o\" ]; then /bin/cat \"{}\"; exit 0; fi; done\n/bin/cat > \"{}\"",
                store_file.display(),
                store_file.display()
            ),
        );
        write_secret_to_os_clipboard("tok-xclip-1").expect("xclip write");
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "tok-xclip-1");
        assert!(!clear_os_clipboard_if_hash_matches(hash_secret("other")));
        assert!(clear_os_clipboard_if_hash_matches(hash_secret(
            "tok-xclip-1"
        )));
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

        // 5. Full write_secret_to_clipboard (no test hook) + clear_clipboard_if_matches_last_secret
        write_secret_to_clipboard("tok-e2e-linux").expect("e2e write");
        assert_eq!(
            std::fs::read_to_string(&store_file).unwrap(),
            "tok-e2e-linux"
        );
        clear_clipboard_if_matches_last_secret();
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

        // 5b. Auto-clear worker thread with short TTL clears matching mock clipboard
        write_secret_to_os_clipboard("tok-auto-ttl").expect("xclip write for ttl");
        schedule_secret_auto_clear_with_ttl("tok-auto-ttl", Duration::from_millis(15));
        for _ in 0..50 {
            if std::fs::read_to_string(&store_file)
                .unwrap_or_default()
                .is_empty()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

        // 6. xclip fails -> fallback to xsel
        write_script("xclip", "exit 1");
        write_script(
            "xsel",
            &format!(
                "for a in \"$@\"; do if [ \"$a\" = \"--output\" ]; then /bin/cat \"{}\"; exit 0; fi; done\n/bin/cat > \"{}\"",
                store_file.display(),
                store_file.display()
            ),
        );
        write_secret_to_os_clipboard("tok-xsel-2").expect("xsel fallback write");
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "tok-xsel-2");
        assert!(clear_os_clipboard_if_hash_matches(hash_secret(
            "tok-xsel-2"
        )));
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");

        // 7. WAYLAND_DISPLAY set -> wl-copy / wl-paste + wl-copy --clear
        std::env::set_var("WAYLAND_DISPLAY", "wayland-0");
        write_script(
            "wl-copy",
            &format!(
                "if [ \"$1\" = \"--clear\" ]; then : > \"{}\"; exit 0; fi\n/bin/cat > \"{}\"",
                store_file.display(),
                store_file.display()
            ),
        );
        write_script(
            "wl-paste",
            &format!("/bin/cat \"{}\"", store_file.display()),
        );
        write_secret_to_os_clipboard("tok-wayland-3").expect("wl-copy write");
        assert_eq!(
            std::fs::read_to_string(&store_file).unwrap(),
            "tok-wayland-3"
        );
        assert!(clear_os_clipboard_if_hash_matches(hash_secret(
            "tok-wayland-3"
        )));
        assert_eq!(std::fs::read_to_string(&store_file).unwrap(), "");
    }
}
