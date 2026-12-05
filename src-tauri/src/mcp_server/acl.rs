//! MCP 配置文件磁盘访问控制（ACL）：Windows 受保护 DACL 与 Unix `0o600` 隔离。

use std::path::Path;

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
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1, SE_FILE_OBJECT,
        SetNamedSecurityInfoW,
    };
    use windows::Win32::Security::{
        ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    };
    use windows::core::{BOOL, PCWSTR};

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
    unsafe {
        GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut p_dacl, &mut dacl_defaulted)
    }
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
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::core::PWSTR;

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
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows::Win32::Security::{
        ACL, ACL_SIZE_INFORMATION, AclSizeInformation, DACL_SECURITY_INFORMATION,
        GetAclInformation, GetSecurityDescriptorControl, PSECURITY_DESCRIPTOR,
        SE_DACL_PROTECTED,
    };
    use windows::core::PCWSTR;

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
}
