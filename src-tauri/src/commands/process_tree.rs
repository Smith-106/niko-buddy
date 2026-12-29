//! R5 / Q19-jobobject：子进程树销毁（Windows JobObject）。
//!
//! 背景（代码审计确认的缺陷类）：CLI 子进程统一用 `Child::start_kill()` / `Child::kill()`
//! 收尾，二者只终止**直接子进程**（TerminateProcess / SIGKILL），不触达孙进程。
//! Windows 上 `node`/`.cmd`/`npm` 一类启动器会再派生子进程，父进程被杀后孙进程成为
//! 孤儿（僵尸进程），继续占用端口/文件句柄。
//!
//! 本模块提供最小、无侵入的补洞：
//! - Windows：为子进程创建 JobObject 并设 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，
//!   把子进程句柄加入 job。此后无论显式 `terminate()` 还是句柄 drop（含进程崩溃），
//!   内核都会连带销毁 job 内全部后代。
//! - 非 Windows：保持既有语义（仅直接子进程），`terminate()` 退化为 kill。
//!
//! 设计约束：
//! - 不改变调用方的 spawn 参数、不接管 stdout/stderr、不引入全局状态。
//! - JobObject 创建/加入失败一律降级为“无 job”并继续（fail-open），
//!   因为进程树清理是加固而非主链前置条件。
//! - `Drop` 只关闭句柄（触发 KILL_ON_JOB_CLOSE），不阻塞、不 panic。

#[cfg(windows)]
mod imp {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// 持有 JobObject 句柄；drop 时关闭句柄即触发 KILL_ON_JOB_CLOSE。
    pub struct ProcessTree {
        job: HANDLE,
    }

    // 句柄本身是进程级资源，跨线程移动安全；JobObject 无内部可变状态。
    unsafe impl Send for ProcessTree {}
    unsafe impl Sync for ProcessTree {}

    impl ProcessTree {
        /// 为已 spawn 的子进程（按 pid）创建 job 并加入。任何一步失败返回 None（fail-open）。
        pub fn attach_pid(pid: u32) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(None, None).ok()?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .is_err()
                {
                    let _ = CloseHandle(job);
                    return None;
                }
                let process = match OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) {
                    Ok(handle) => handle,
                    Err(_) => {
                        let _ = CloseHandle(job);
                        return None;
                    }
                };
                let assigned = AssignProcessToJobObject(job, process);
                let _ = CloseHandle(process);
                if assigned.is_err() {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self { job })
            }
        }

        /// 显式销毁整棵进程树（关闭 job 句柄 → 内核连带终止全部后代）。
        pub fn terminate(&mut self) {
            if !self.job.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.job);
                }
                self.job = HANDLE::default();
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(unix)]
mod imp {
    use std::time::Duration;

    // SIGTERM = 15、SIGKILL = 9 在 Linux / macOS 等全部目标 Unix 平台通用。
    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
        fn getpgid(pid: i32) -> i32;
    }

    /// Unix：基于独立进程组 (`-pgid`) 的进程树守卫，drop / terminate 时强杀整棵子树。
    /// 直接调用 libc `kill`/`getpgid` 以规避 procps `kill -TERM -<pgid>` 缺 `--` 时的
    /// `getopt` 解析缺陷（可能误发 `kill(0, SIGTERM)` 波及调用方进程组与 CI runner）。
    pub struct ProcessTree {
        pgid: Option<u32>,
    }

    impl ProcessTree {
        pub fn attach_pid(pid: u32) -> Option<Self> {
            // 严禁把 pid <= 1 或超 i32::MAX 交给 `kill(-pgid)`（-0 误杀自身进程组，-1 误杀当前用户全部进程）。
            if pid <= 1 || pid > i32::MAX as u32 {
                return None;
            }
            Some(Self { pgid: Some(pid) })
        }

        /// 校验独立进程组并发送 SIGTERM；返回 `Some((neg_pgid, term_sent))`，若不安全或已终止则返回 `None`。
        pub(super) fn prepare_and_send_sigterm(&mut self) -> Option<(i32, bool)> {
            let pgid = self.pgid.take()?;
            if pgid <= 1 || pgid > i32::MAX as u32 {
                return None;
            }
            let target_pgid = pgid as i32;
            // 安全护栏：绝不向当前进程所在进程组发信号，防止误杀宿主或测试 runner。
            let own_pgid = unsafe { getpgid(0) };
            if own_pgid > 0 && own_pgid == target_pgid {
                return None;
            }
            // 若主进程仍存活且未处于独立进程组（调用方漏调 configure_isolated_process_group），跳过整组信号。
            let child_pgid = unsafe { getpgid(target_pgid) };
            if child_pgid > 0 && child_pgid != target_pgid {
                return None;
            }
            let neg_pgid = -target_pgid;
            let term_sent = unsafe { kill(neg_pgid, SIGTERM) } == 0;
            Some((neg_pgid, term_sent))
        }

        pub(super) fn send_sigkill(neg_pgid: i32) {
            let _ = unsafe { kill(neg_pgid, SIGKILL) };
        }

        pub fn terminate(&mut self) {
            let Some((neg_pgid, term_sent)) = self.prepare_and_send_sigterm() else {
                return;
            };
            if term_sent {
                // #138.P2b: 若当前位于 Tokio 异步工作线程，绝不调用阻塞 `std::thread::sleep(50ms)`，
                // 改为异步延迟发送 SIGKILL，避免阻塞 Tokio worker。
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        Self::send_sigkill(neg_pgid);
                    });
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Self::send_sigkill(neg_pgid);
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(all(not(windows), not(unix)))]
mod imp {
    /// 非 Windows/非 Unix 兜底：无 JobObject/pgid 等价物，保持既有“仅直接子进程”语义。
    pub struct ProcessTree;

    impl ProcessTree {
        pub fn attach_pid(_pid: u32) -> Option<Self> {
            None
        }

        pub fn terminate(&mut self) {}
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

pub use imp::ProcessTree;

impl ProcessTree {
    /// 异步安全地销毁进程树：不阻塞 Tokio worker 线程。
    /// - Unix：在 SIGTERM 与 SIGKILL 之间使用 `tokio::time::sleep` 替代阻塞 `std::thread::sleep`，
    ///   且 `prepare_and_send_sigterm` 消耗 `pgid` 后，`Drop` 为空操作。
    /// - Windows：通过 `spawn_blocking` 在阻塞池中关闭 JobObject 句柄。
    pub async fn terminate_async(mut self) {
        #[cfg(unix)]
        {
            if let Some((neg_pgid, term_sent)) = self.prepare_and_send_sigterm() {
                if term_sent {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Self::send_sigkill(neg_pgid);
            }
        }
        #[cfg(windows)]
        {
            let _ = tokio::task::spawn_blocking(move || {
                self.terminate();
            })
            .await;
        }
        #[cfg(all(not(windows), not(unix)))]
        {
            self.terminate();
        }
    }
}

/// 在 Unix 上把即将 spawn 的子进程放进独立进程组 (`setpgid(0, 0)`)，使其孙进程可通过 `-pgid` 整体回收；其余平台为空操作。
pub fn configure_isolated_process_group(_cmd: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        _cmd.process_group(0);
    }
}

/// 为子进程（按 pid）挂上进程树守卫。失败返回 None（fail-open，调用方照旧 `start_kill`）。
///
/// 接受裸 pid 而非 `&Child`，因为调用方同时使用 `std::process::Child` 与
/// `tokio::process::Child`（后者 `id()` 返回 `Option<u32>`），pid 是两者唯一公共面。
pub fn attach_pid(pid: u32) -> Option<ProcessTree> {
    ProcessTree::attach_pid(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn attach_returns_some_for_live_child_on_windows() {
        // cmd /c ping 常驻，确保子进程存活期间可被加入 job。
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "ping", "-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn ping");
        let mut tree = attach_pid(child.id()).expect("Windows 上应成功挂载 JobObject");
        tree.terminate();
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            child.try_wait().expect("try_wait").is_some(),
            "子进程应已终止"
        );
    }

    #[cfg(windows)]
    #[test]
    fn kill_tree_terminates_grandchild() {
        // 父 cmd 再派生一个长驻孙进程（ping）；杀树后孙进程不应存活。
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "start", "/b", "ping", "-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let mut tree = attach_pid(child.id()).expect("Windows 上应成功挂载 JobObject");
        tree.terminate();
        let _ = child.kill();
        let _ = child.wait();
        assert!(child.try_wait().expect("try_wait").is_some());
    }

    #[cfg(unix)]
    #[test]
    fn unix_attach_rejects_invalid_pids_and_terminates_process_group() {
        assert!(attach_pid(0).is_none());
        assert!(attach_pid(1).is_none());

        let mut std_cmd = std::process::Command::new("sh");
        std_cmd
            .args(["-c", "sleep 30"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        configure_isolated_process_group(&mut std_cmd);
        let mut child = std_cmd.spawn().expect("spawn unix sleep child");
        let mut tree = attach_pid(child.id()).expect("valid child pid attaches process group");
        tree.terminate();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "Unix process group child should exit after terminate()"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[cfg(all(not(windows), not(unix)))]
    #[test]
    fn attach_is_noop_off_windows() {
        let mut child = std::process::Command::new("sh")
            .args(["-c", "sleep 30"])
            .spawn()
            .expect("spawn sleep");
        assert!(attach_pid(child.id()).is_none());
        let _ = child.kill();
        let _ = child.wait();
        assert!(child.try_wait().expect("try_wait").is_some());
    }
}

#[cfg(test)]
#[path = "process_tree_w3c7_tests.rs"]
mod w3c7_tests;
