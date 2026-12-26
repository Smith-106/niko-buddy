// SPDX-License-Identifier: MIT
//! Process liveness & boot-session identity guard to eliminate PID-reuse false positives.
//!
//! Combines `boot_uuid` + `pid` + OS `process_start_time_ns` so that:
//! - After an OS reboot (`boot_uuid` changes), stale WAL / lock records are immediately dead.
//! - After a crash followed by OS PID recycling, mismatched `process_start_time_ns` proves the
//!   original owner is gone even if another process now occupies the same numeric PID.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use sha2::{Digest, Sha256};

/// Durable process ownership identity persisted into WAL envelopes and lock leases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub boot_uuid: String,
    pub pid: u32,
    pub process_start_time_ns: u64,
}

static BOOT_UUID_CACHE: OnceLock<String> = OnceLock::new();
static CURRENT_IDENTITY_CACHE: OnceLock<ProcessIdentity> = OnceLock::new();

/// Return the current OS boot session UUID (stable across processes within one OS boot,
/// guaranteed to change across OS reboots).
pub fn current_boot_uuid() -> String {
    BOOT_UUID_CACHE.get_or_init(compute_boot_uuid).clone()
}

#[cfg(windows)]
fn compute_boot_uuid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows::Win32::System::SystemInformation::GetTickCount64;

    // SAFETY: GetTickCount64 has no preconditions and returns milliseconds since OS boot.
    let uptime_ms = unsafe { GetTickCount64() };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    // Bucket to 10-second granularity so sibling processes launched in the same OS boot
    // derive the exact same boot UUID despite minor wall-clock/tick jitter.
    let boot_epoch_10s = now_ms.saturating_sub(uptime_ms) / 10_000;
    let host = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "win-host".to_string());
    let mut hasher = Sha256::new();
    hasher.update(b"niko-buddy-boot-v1:");
    hasher.update(host.as_bytes());
    hasher.update(b":");
    hasher.update(boot_epoch_10s.to_le_bytes());
    let digest = hasher.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-4{:01x}{:02x}-8{:01x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3],
        digest[4], digest[5],
        digest[6] & 0x0f, digest[7],
        digest[8] & 0x0f, digest[9],
        digest[10], digest[11], digest[12], digest[13], digest[14], digest[15]
    )
}

#[cfg(target_os = "linux")]
fn compute_boot_uuid() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("linux-boot-{}", uuid::Uuid::new_v4()))
}

#[cfg(target_os = "macos")]
fn compute_boot_uuid() -> String {
    std::process::Command::new("sysctl")
        .args(["-n", "kern.bootsessionuuid"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("macos-boot-{}", uuid::Uuid::new_v4()))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn compute_boot_uuid() -> String {
    format!("boot-{}", uuid::Uuid::new_v4())
}

/// Query the OS creation timestamp (Unix epoch nanoseconds on Windows, kernel ticks/hash on Unix)
/// for a currently running process. Returns `None` if the process does not exist or has exited.
#[cfg(windows)]
pub fn query_process_start_time_ns(pid: u32) -> Option<u64> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return None;
    }

    // Windows FILETIME epoch (1601-01-01) -> Unix epoch (1970-01-01) offset in 100ns intervals.
    const WINDOWS_TO_UNIX_100NS: u64 = 116_444_736_000_000_000;

    // SAFETY: Handle is validated non-null and unconditionally closed before return.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut exit_code: u32 = 0;
        let alive = GetExitCodeProcess(handle, &mut exit_code).is_ok()
            && exit_code == STILL_ACTIVE.0 as u32;
        if !alive {
            let _ = CloseHandle(handle);
            return None;
        }
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).is_ok();
        let _ = CloseHandle(handle);
        if !ok {
            return None;
        }
        let raw_100ns = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        let unix_100ns = raw_100ns.saturating_sub(WINDOWS_TO_UNIX_100NS);
        Some(unix_100ns.saturating_mul(100))
    }
}

#[cfg(target_os = "linux")]
pub fn query_process_start_time_ns(pid: u32) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = stat.rfind(')')?;
    let after = stat.get(rparen + 2..)?;
    let fields: Vec<&str> = after.split_whitespace().collect();
    // Field 3 is state (index 0); zombie ('Z') or dead ('X') is no longer alive.
    let state = *fields.first()?;
    if state == "Z" || state == "X" {
        return None;
    }
    // Field 22 (starttime in clock ticks since boot) is index 19 after ') '.
    let ticks = fields.get(19)?.parse::<u64>().ok()?;
    Some(ticks)
}

#[cfg(target_os = "macos")]
pub fn query_process_start_time_ns(pid: u32) -> Option<u64> {
    use sha2::{Digest, Sha256};
    if pid == 0 {
        return None;
    }
    let output = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    Some(u64::from_le_bytes(bytes))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn query_process_start_time_ns(pid: u32) -> Option<u64> {
    if pid == std::process::id() {
        Some(1)
    } else {
        None
    }
}

/// Return the durable `ProcessIdentity` of the current process.
pub fn current_process_identity() -> ProcessIdentity {
    CURRENT_IDENTITY_CACHE
        .get_or_init(|| {
            let pid = std::process::id();
            let start = query_process_start_time_ns(pid).unwrap_or(1);
            ProcessIdentity {
                boot_uuid: current_boot_uuid(),
                pid,
                process_start_time_ns: start,
            }
        })
        .clone()
}

/// Verify whether the owner process identified by `identity` is STILL alive in the
/// same OS boot session with the exact same OS creation timestamp (anti-PID-reuse).
pub fn is_process_identity_alive(identity: &ProcessIdentity) -> bool {
    if identity.pid == 0 || identity.boot_uuid.trim().is_empty() {
        return false;
    }
    if identity.boot_uuid != current_boot_uuid() {
        return false;
    }
    let Some(actual_start) = query_process_start_time_ns(identity.pid) else {
        return false;
    };
    actual_start == identity.process_start_time_ns
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_identity_is_alive_and_detects_reboot_or_pid_reuse() {
        let me = current_process_identity();
        assert!(!me.boot_uuid.is_empty());
        assert_eq!(me.pid, std::process::id());
        assert!(me.process_start_time_ns > 0);
        assert!(is_process_identity_alive(&me));

        // Reboot simulation: different boot_uuid must report dead even with live PID + start time
        let rebooted = ProcessIdentity {
            boot_uuid: "00000000-0000-4000-8000-000000000000".to_string(),
            pid: me.pid,
            process_start_time_ns: me.process_start_time_ns,
        };
        assert!(!is_process_identity_alive(&rebooted));

        // PID reuse simulation: same boot_uuid & live PID, different process creation time -> dead!
        let reused_pid = ProcessIdentity {
            boot_uuid: me.boot_uuid.clone(),
            pid: me.pid,
            process_start_time_ns: me.process_start_time_ns.saturating_sub(1_000_000_000),
        };
        assert!(!is_process_identity_alive(&reused_pid));

        // Zero PID -> dead
        let zero = ProcessIdentity {
            boot_uuid: me.boot_uuid,
            pid: 0,
            process_start_time_ns: 0,
        };
        assert!(!is_process_identity_alive(&zero));
    }
}
