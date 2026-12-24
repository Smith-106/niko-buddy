// SPDX-License-Identifier: GPL-3.0-only

//! Windows DPAPI fallback secret encryption (`enc::v3::`).
//!
//! Binds encrypted secrets to the current Windows user account via `CryptProtectData` /
//! `CryptUnprotectData` with fixed domain-separation entropy so that fallback secrets
//! cannot be decrypted by other OS users or copied across machines.

use base64::Engine as _;

pub(crate) const DPAPI_PREFIX_V3: &str = "enc::v3::";

/// Returns `true` on Windows where current-user DPAPI is natively available.
pub(crate) fn is_dpapi_supported() -> bool {
    cfg!(windows)
}

/// Encrypts a UTF-8 secret with Windows DPAPI and returns `enc::v3::<base64>`.
///
/// Empty plaintext passes through as an empty string on Windows; non-Windows targets
/// fail closed with `"dpapi_unsupported_platform"`.
pub(crate) fn dpapi_encrypt_secret(plaintext: &str) -> Result<String, String> {
    if !is_dpapi_supported() {
        return Err("dpapi_unsupported_platform".to_string());
    }
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let encrypted = dpapi_protect_bytes(plaintext.as_bytes())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&encrypted);
    Ok(format!("{DPAPI_PREFIX_V3}{b64}"))
}

/// Decrypts an `enc::v3::<base64>` payload protected by [`dpapi_encrypt_secret`].
pub(crate) fn dpapi_decrypt_secret(ciphertext: &str) -> Result<String, String> {
    if !is_dpapi_supported() {
        return Err("dpapi_unsupported_platform".to_string());
    }
    let encoded = ciphertext
        .strip_prefix(DPAPI_PREFIX_V3)
        .ok_or_else(|| "dpapi_invalid_prefix: expected enc::v3::".to_string())?;
    if encoded.is_empty() {
        return Err("dpapi_empty_ciphertext".to_string());
    }
    let raw_cipher = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| "dpapi_invalid_base64".to_string())?;
    if raw_cipher.is_empty() {
        return Err("dpapi_empty_ciphertext".to_string());
    }
    let plain_bytes = dpapi_unprotect_bytes(&raw_cipher)?;
    String::from_utf8(plain_bytes).map_err(|_| "dpapi_invalid_utf8".to_string())
}

#[cfg(windows)]
fn dpapi_protect_bytes(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    win_dpapi::protect_bytes(plaintext)
}

#[cfg(windows)]
fn dpapi_unprotect_bytes(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    win_dpapi::unprotect_bytes(ciphertext)
}

#[cfg(not(windows))]
fn dpapi_protect_bytes(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("dpapi_unsupported_platform".to_string())
}

#[cfg(not(windows))]
fn dpapi_unprotect_bytes(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("dpapi_unsupported_platform".to_string())
}

#[cfg(windows)]
mod win_dpapi {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const DPAPI_ENTROPY_V3: &[u8] = b"niko-buddy:dpapi-fallback:v3";

    /// RAII 守卫：确保 DPAPI 通过 `LocalAlloc` 分配的输出缓冲区在任何返回路径均被释放，
    /// 并在解密明文场景下先执行易失清零再调用 `LocalFree`。
    struct OwnedDpapiBlob {
        blob: CRYPT_INTEGER_BLOB,
        zeroize_on_drop: bool,
    }

    impl OwnedDpapiBlob {
        fn empty(zeroize_on_drop: bool) -> Self {
            Self {
                blob: CRYPT_INTEGER_BLOB::default(),
                zeroize_on_drop,
            }
        }

        fn as_mut_ptr(&mut self) -> *mut CRYPT_INTEGER_BLOB {
            std::ptr::from_mut(&mut self.blob)
        }

        fn as_slice(&self) -> &[u8] {
            if self.blob.pbData.is_null() || self.blob.cbData == 0 {
                return &[];
            }
            // SAFETY: DPAPI 成功返回后，`pbData` 在 `Drop` 前指向有效且长度为 `cbData` 的内存。
            unsafe { std::slice::from_raw_parts(self.blob.pbData, self.blob.cbData as usize) }
        }
    }

    impl Drop for OwnedDpapiBlob {
        fn drop(&mut self) {
            if !self.blob.pbData.is_null() {
                // SAFETY: `pbData` 由 Win32 DPAPI 经 `LocalAlloc` 分配且仅由本守卫独占；
                // 解密明文缓冲区在释放前逐字节易失清零，随后调用 `LocalFree` 释放一次。
                unsafe {
                    if self.zeroize_on_drop && self.blob.cbData > 0 {
                        let len = self.blob.cbData as usize;
                        for offset in 0..len {
                            std::ptr::write_volatile(self.blob.pbData.add(offset), 0);
                        }
                    }
                    let _ = LocalFree(Some(HLOCAL(self.blob.pbData.cast())));
                }
                self.blob.pbData = std::ptr::null_mut();
                self.blob.cbData = 0;
            }
        }
    }

    fn make_input_blob(bytes: &[u8]) -> Result<CRYPT_INTEGER_BLOB, String> {
        let len = u32::try_from(bytes.len()).map_err(|_| "dpapi_input_too_large".to_string())?;
        Ok(CRYPT_INTEGER_BLOB {
            cbData: len,
            pbData: bytes.as_ptr().cast_mut(),
        })
    }

    pub(super) fn protect_bytes(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let data_in = make_input_blob(plaintext)?;
        let entropy = make_input_blob(DPAPI_ENTROPY_V3)?;
        let mut out_guard = OwnedDpapiBlob::empty(false);

        // SAFETY: `data_in` 与 `entropy` 在调用期指向有效只读切片；输出缓冲区归 `out_guard` 独占管理。
        unsafe {
            CryptProtectData(
                std::ptr::from_ref(&data_in),
                PCWSTR(std::ptr::null()),
                Some(std::ptr::from_ref(&entropy)),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                out_guard.as_mut_ptr(),
            )
        }
        .map_err(|err| format!("dpapi_protect_failed: {err}"))?;

        let out_slice = out_guard.as_slice();
        if out_slice.is_empty() {
            return Err("dpapi_protect_empty_output".to_string());
        }
        Ok(out_slice.to_vec())
    }

    pub(super) fn unprotect_bytes(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        let data_in = make_input_blob(ciphertext)?;
        let entropy = make_input_blob(DPAPI_ENTROPY_V3)?;
        let mut out_guard = OwnedDpapiBlob::empty(true);

        // SAFETY: `data_in` 与 `entropy` 在调用期指向有效只读切片；`ppszdatadescr` 为 `None`
        // 避免额外分配描述字符串；明文输出归 `out_guard` 独占并在析构时清零释放。
        unsafe {
            CryptUnprotectData(
                std::ptr::from_ref(&data_in),
                None,
                Some(std::ptr::from_ref(&entropy)),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                out_guard.as_mut_ptr(),
            )
        }
        .map_err(|err| format!("dpapi_unprotect_failed: {err}"))?;

        Ok(out_guard.as_slice().to_vec())
    }
}
