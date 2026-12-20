//! MCP 配置文件磁盘访问控制（ACL）：Windows 受保护 DACL 与 Unix `0o600` 隔离。
//!
//! 同时提供零 TOCTOU 窗口的创建/原子写原语（`create_restricted_file_exclusive` /
//! `write_restricted_file_atomic`）：文件在写入首个敏感字节前即带有受保护 ACL，
//! 消除「先写明文/盐值，再补设权限」的瞬时竞态窗口。

use std::io::Write;
use std::path::Path;

/// 原子创建一个仅限当前用户访问的新文件并写入 `content`；若目标已存在返回 `Ok(false)`。
/// 权限在内核创建文件句柄时即生效（Unix `O_CREAT|O_EXCL` `0o600`；Windows `CreateFileW` + `SECURITY_ATTRIBUTES`），
/// 在任何敏感字节落盘前消除 TOCTOU 暴露窗口。
pub fn create_restricted_file_exclusive(path: &Path, content: &[u8]) -> Result<bool, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent directory for '{}': {e}",
                    path.display()
                )
            })?;
        }
    }
    let Some(mut file) = open_new_restricted_file(path)? else {
        return Ok(false);
    };
    if let Err(err) = file
        .write_all(content)
        .and_then(|_| file.sync_all())
    {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "Failed to write restricted file '{}': {err}",
            path.display()
        ));
    }
    Ok(true)
}

/// 零 TOCTOU 原子写受限文件：先以受保护 ACL 创建同目录临时文件、落盘 `sync_all`，
/// 再原子替换目标路径并复核权限，确保磁盘上任意时刻都不存在宽松权限的敏感内容。
pub fn write_restricted_file_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("Target path '{}' has no parent directory", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|e| {
        format!(
            "Failed to create parent directory '{}': {e}",
            parent.display()
        )
    })?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("secret");
    let tmp_path = parent.join(format!(
        ".{file_name}.acl-tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));

    let Some(mut tmp_file) = open_new_restricted_file(&tmp_path)? else {
        return Err(format!(
            "Unexpected collision creating temporary restricted file '{}'",
            tmp_path.display()
        ));
    };
    if let Err(err) = tmp_file
        .write_all(content)
        .and_then(|_| tmp_file.sync_all())
    {
        drop(tmp_file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to stage restricted file '{}': {err}",
            path.display()
        ));
    }
    drop(tmp_file);

    if let Err(err) = replace_file_with_retry(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    restrict_file_to_current_user(path)?;
    Ok(())
}

fn replace_file_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: [u64; 3] = [20, 50, 100];
        let mut last_err = None;
        for attempt in 0..=RETRY_DELAYS_MS.len() {
            match std::fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let is_transient = err
                        .raw_os_error()
                        .is_some_and(|code| matches!(code, 5 | 32 | 33));
                    last_err = Some(err);
                    if !is_transient {
                        break;
                    }
                    if let Some(&delay_ms) = RETRY_DELAYS_MS.get(attempt) {
                        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                    }
                }
            }
        }
        Err(format!(
            "Failed to atomically replace '{}' with '{}': {}",
            dst.display(),
            src.display(),
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown error".to_string())
        ))
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(src, dst).map_err(|e| {
            format!(
                "Failed to atomically rename '{}' to '{}': {e}",
                src.display(),
                dst.display()
            )
        })
    }
}

#[cfg(unix)]
fn open_new_restricted_file(path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::fs::OpenOptions;
    use std::io::ErrorKind;
    use std::os::unix::fs::OpenOptionsExt;

    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(err) => Err(format!(
            "Failed to create restricted file '{}': {err}",
            path.display()
        )),
    }
}

#[cfg(windows)]
fn open_new_restricted_file(path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use windows::core::{BOOL, PCWSTR};
    use windows::Win32::Foundation::ERROR_FILE_EXISTS;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE, FILE_SHARE_MODE,
    };

    let sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)");
    let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();

    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: `sddl_wide` 为合法空结尾 UTF-16 SDDL 字符串，`sd` 由 `OwnedLocalAlloc` 释放。
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(|e| format!("Failed to build protected SDDL security descriptor: {e}"))?;
    let _sd_guard = OwnedLocalAlloc(sd.0);

    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: BOOL(0),
    };
    let path_wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `path_wide` 空结尾且 `sa.lpSecurityDescriptor` 在 `_sd_guard` 存活期间有效。
    let handle_res = unsafe {
        CreateFileW(
            PCWSTR(path_wide.as_ptr()),
            FILE_GENERIC_WRITE.0,
            FILE_SHARE_MODE(0),
            Some(&sa),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    };
    match handle_res {
        Ok(handle) => {
            // SAFETY: `CreateFileW` 成功返回独占有效 OS 文件句柄，移交 `std::fs::File` 托管。
            let file = unsafe { std::fs::File::from_raw_handle(handle.0) };
            Ok(Some(file))
        }
        Err(err) => {
            if err.code() == ERROR_FILE_EXISTS.to_hresult() {
                return Ok(None);
            }
            Err(format!(
                "Failed to create NTFS-restricted file '{}': {err}",
                path.display()
            ))
        }
    }
}

#[cfg(all(not(windows), not(unix)))]
fn open_new_restricted_file(path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::fs::OpenOptions;
    use std::io::ErrorKind;

    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(err) => Err(format!(
            "Failed to create file '{}': {err}",
            path.display()
        )),
    }
}

#[cfg(unix)]
pub fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|e| {
        format!(
            "Failed to restrict permissions on '{}': {e}",
            path.display()
        )
    })
}

#[cfg(windows)]
pub fn restrict_file_to_current_user(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{BOOL, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW,
        SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    };

    let sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)");
    let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();

    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: `sddl_wide` 为合法空结尾 UTF-16 SDDL 字符串，`sd` 由 Windows `LocalAlloc` 分配并由 `OwnedLocalAlloc` 释放。
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(|e| format!("Failed to build protected SDDL security descriptor: {e}"))?;
    let _sd_guard = OwnedLocalAlloc(sd.0);

    let mut dacl_present = BOOL(0);
    let mut p_dacl: *mut ACL = std::ptr::null_mut();
    let mut dacl_defaulted = BOOL(0);
    // SAFETY: `sd` 为刚转换得到的有效自相对安全描述符，输出指针均为有效栈变量。
    unsafe { GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut p_dacl, &mut dacl_defaulted) }
        .map_err(|e| format!("GetSecurityDescriptorDacl failed: {e}"))?;
    if !dacl_present.as_bool() || p_dacl.is_null() {
        return Err("Constructed security descriptor does not contain a DACL".to_string());
    }

    let path_wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `path_wide` 空结尾且 `p_dacl` 在 `_sd_guard` 存活期间保持有效。
    let err = unsafe {
        SetNamedSecurityInfoW(
            PCWSTR(path_wide.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(p_dacl as *const ACL),
            None,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(format!(
            "Failed to restrict NTFS DACL on '{}': win32 error {}",
            path.display(),
            err.0
        ));
    }
    Ok(())
}

#[cfg(all(not(windows), not(unix)))]
pub fn restrict_file_to_current_user(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
struct OwnedHandle(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: 持有者独占该进程令牌句柄，析构时仅关闭一次。
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
struct OwnedLocalAlloc(*mut core::ffi::c_void);

#[cfg(windows)]
impl Drop for OwnedLocalAlloc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: 指针由 `LocalAlloc` 家族 API 返回且非空，析构时释放一次。
            unsafe {
                let _ = windows::Win32::Foundation::LocalFree(Some(
                    windows::Win32::Foundation::HLOCAL(self.0),
                ));
            }
        }
    }
}

#[cfg(windows)]
fn current_user_sid_string() -> Result<String, String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut raw_token = HANDLE::default();
    // SAFETY: 获取当前进程查询权限令牌并移交 RAII `OwnedHandle` 管理。
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) }
        .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
    let token = OwnedHandle(raw_token);

    let mut needed: u32 = 0;
    // SAFETY: 首次调用探测 `TokenUser` 所需缓冲区字节数。
    let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut needed) };
    if needed == 0 {
        return Err("GetTokenInformation returned zero size for TokenUser".to_string());
    }

    let mut buf = vec![0u8; needed as usize];
    // SAFETY: `buf` 长度严格等于或大于探测到的 `needed` 字节。
    unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buf.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    }
    .map_err(|e| format!("GetTokenInformation(TokenUser) failed: {e}"))?;
    if buf.len() < std::mem::size_of::<TOKEN_USER>() {
        return Err("TokenUser buffer smaller than expected".to_string());
    }

    // SAFETY: `GetTokenInformation(TokenUser)` 成功返回后缓冲区头部即有效 `TOKEN_USER`。
    let token_user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    let mut sid_pwstr = PWSTR::null();
    // SAFETY: `token_user.User.Sid` 在 `buf` 存活期间有效，`sid_pwstr` 交由 `OwnedLocalAlloc` 释放。
    unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_pwstr) }
        .map_err(|e| format!("ConvertSidToStringSidW failed: {e}"))?;
    let _sid_guard = OwnedLocalAlloc(sid_pwstr.0.cast());

    // SAFETY: `ConvertSidToStringSidW` 返回有效空结尾 UTF-16 字符串指针。
    unsafe { sid_pwstr.to_string() }
        .map_err(|e| format!("Failed to decode Windows user SID string: {e}"))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows::Win32::Security::{
        AclSizeInformation, GetAclInformation, GetSecurityDescriptorControl, ACL,
        ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SE_DACL_PROTECTED,
    };

    #[test]
    fn restrict_file_to_current_user_sets_protected_two_ace_dacl() {
        let dir = std::env::temp_dir().join(format!(
            "nb-acl-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("mcp_config.json");
        std::fs::write(&file, "{}\n").unwrap();

        restrict_file_to_current_user(&file).expect("apply protected ACL");

        let path_wide: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut p_dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        // SAFETY: 读取刚创建测试文件的 DACL 与安全描述符。
        let err = unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut p_dacl),
                None,
                &mut sd,
            )
        };
        assert_eq!(err, ERROR_SUCCESS);
        let _sd_guard = OwnedLocalAlloc(sd.0);
        assert!(!p_dacl.is_null());

        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        // SAFETY: 查询 `sd` 控制位以验证已启用保护标记 `SE_DACL_PROTECTED`。
        unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) }
            .expect("GetSecurityDescriptorControl");
        assert_ne!(
            control & SE_DACL_PROTECTED.0,
            0,
            "DACL must be protected from parent inheritance"
        );

        let mut acl_info = ACL_SIZE_INFORMATION::default();
        // SAFETY: 查询 ACL 条目数量，确认仅保留当前用户与 SYSTEM 两条 ACE。
        unsafe {
            GetAclInformation(
                p_dacl,
                (&mut acl_info as *mut ACL_SIZE_INFORMATION).cast(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .expect("GetAclInformation");
        assert_eq!(acl_info.AceCount, 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_restricted_file_atomic_and_exclusive_create_protected_dacl_from_creation() {
        let dir = std::env::temp_dir().join(format!(
            "nb-acl-atomic-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let exclusive_file = dir.join(".device-salt-v2");
        assert!(create_restricted_file_exclusive(&exclusive_file, b"secret-salt").unwrap());
        assert!(!create_restricted_file_exclusive(&exclusive_file, b"second").unwrap());
        assert_eq!(std::fs::read(&exclusive_file).unwrap(), b"secret-salt");

        let atomic_file = dir.join("mcp_config.json");
        write_restricted_file_atomic(&atomic_file, b"{\"token\":\"a\"}\n").unwrap();
        write_restricted_file_atomic(&atomic_file, b"{\"token\":\"b\"}\n").unwrap();
        assert_eq!(std::fs::read(&atomic_file).unwrap(), b"{\"token\":\"b\"}\n");

        for target in [&exclusive_file, &atomic_file] {
            let path_wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
            let mut p_dacl: *mut ACL = std::ptr::null_mut();
            let mut sd = PSECURITY_DESCRIPTOR::default();
            // SAFETY: 查询目标文件 DACL 验证受保护位与 2 条 ACE。
            let err = unsafe {
                GetNamedSecurityInfoW(
                    PCWSTR(path_wide.as_ptr()),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    None,
                    None,
                    Some(&mut p_dacl),
                    None,
                    &mut sd,
                )
            };
            assert_eq!(err, ERROR_SUCCESS);
            let _sd_guard = OwnedLocalAlloc(sd.0);
            let mut control: u16 = 0;
            let mut revision: u32 = 0;
            unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) }.unwrap();
            assert_ne!(control & SE_DACL_PROTECTED.0, 0);
            let mut acl_info = ACL_SIZE_INFORMATION::default();
            unsafe {
                GetAclInformation(
                    p_dacl,
                    (&mut acl_info as *mut ACL_SIZE_INFORMATION).cast(),
                    std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                    AclSizeInformation,
                )
            }
            .unwrap();
            assert_eq!(acl_info.AceCount, 2);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
