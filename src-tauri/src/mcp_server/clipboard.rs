// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! OS 剪贴板敏感凭据直写辅助模块（用于 `mcp_server_copy_token` 零 WebView 暴露复制）。
//!
//! 安全不变量：
//! - 明文 Bearer Token 仅在 Rust 进程内短生命周期流转并立即写零（`write_volatile`）；
//! - 错误信息与日志绝不包含明文内容；
//! - Windows 下额外设置 `ExcludeClipboardContentFromMonitorProcessing`、
//!   `CanIncludeInClipboardHistory = 0`、`CanUploadToCloudClipboard = 0`，避免进入系统剪贴板历史或云剪贴板同步；
//! - macOS / Linux 下一律通过 `stdin` 管道传给剪贴板工具（绝不通过命令行参数传递）。

#[cfg(test)]
type ClipboardHook = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

#[cfg(test)]
static TEST_CLIPBOARD_HOOK: std::sync::Mutex<Option<ClipboardHook>> = std::sync::Mutex::new(None);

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
        let guard = TEST_CLIPBOARD_HOOK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(hook) = guard.as_ref() {
            return hook(secret);
        }
    }

    write_secret_to_os_clipboard(secret)
}

#[cfg(target_os = "windows")]
fn encode_utf16_nul(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0u16)).collect()
}

#[cfg(target_os = "windows")]
fn write_secret_to_os_clipboard(secret: &str) -> Result<(), String> {
    use std::ptr::copy_nonoverlapping;
    use std::time::Duration;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT: u32 = 13;
    const OPEN_MAX_ATTEMPTS: usize = 6;
    const OPEN_RETRY_DELAY_MS: u64 = 15;

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: 仅在 `OpenClipboard` 成功获取剪贴板锁后构造该守卫，离开作用域必释放锁。
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn alloc_and_fill_global(bytes: &[u8]) -> Result<HGLOBAL, String> {
        // SAFETY: `GlobalAlloc(GMEM_MOVEABLE, bytes.len())` 分配可移动堆块供剪贴板接管。
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }
            .map_err(|e| format!("Failed to allocate Windows clipboard memory: {e}"))?;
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

    let mut opened = false;
    let mut last_err = String::new();
    for attempt in 0..OPEN_MAX_ATTEMPTS {
        // SAFETY: 传入 `None` 表示当前任务关联窗口打开剪贴板；短重试避免偶发占用失败。
        match unsafe { OpenClipboard(None) } {
            Ok(()) => {
                opened = true;
                break;
            }
            Err(err) => {
                last_err = err.to_string();
                if attempt + 1 < OPEN_MAX_ATTEMPTS {
                    std::thread::sleep(Duration::from_millis(OPEN_RETRY_DELAY_MS));
                }
            }
        }
    }
    if !opened {
        return Err(format!(
            "Failed to open Windows clipboard after retries: {last_err}"
        ));
    }
    let _guard = ClipboardGuard;

    // SAFETY: 已打开剪贴板；清空旧内容后再写入新数据。
    unsafe { EmptyClipboard() }.map_err(|e| format!("Failed to empty Windows clipboard: {e}"))?;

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
fn write_secret_to_os_clipboard(secret: &str) -> Result<(), String> {
    pipe_secret_to_command("pbcopy", &[], secret)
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
fn pipe_secret_to_command(program: &str, args: &[&str], secret: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn clipboard helper `{program}`: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(secret.as_bytes())
            .map_err(|e| format!("Failed to write secret to `{program}` stdin: {e}"))?;
    }
    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for `{program}`: {e}"))?;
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
        let mut guard = TEST_CLIPBOARD_HOOK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(Box::new(hook));
        Self
    }
}

#[cfg(test)]
impl Drop for TestClipboardGuard {
    fn drop(&mut self) {
        let mut guard = TEST_CLIPBOARD_HOOK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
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
}
