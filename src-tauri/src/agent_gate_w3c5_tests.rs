// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-gate-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir temp");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct GateRootRestore {
    prev_root: Option<ActiveRootCache>,
    prev_halted: bool,
}

impl GateRootRestore {
    fn capture() -> Self {
        let prev_root = crate::err_ctx::rwlock_read_recover(&ACTIVE_ROOT).clone();
        let prev_halted = HALTED_HINT.load(Ordering::Acquire);
        Self {
            prev_root,
            prev_halted,
        }
    }
}

impl Drop for GateRootRestore {
    fn drop(&mut self) {
        *crate::err_ctx::rwlock_write_recover(&ACTIVE_ROOT) = self.prev_root.take();
        HALTED_HINT.store(self.prev_halted, Ordering::Release);
        __reset_state_for_test();
    }
}

fn trip_halt(target: &str) -> String {
    for _ in 0..(LOOP_THRESHOLD - 1) {
        let out = gate_authorize("deleteFile", target, GateActor::Agent);
        assert_eq!(out.decision, Decision::RequireConfirm);
        let id = out.request_id.expect("request id");
        let _ = resolve_impl(&id, Decision::Denied, "no");
    }
    let halting = gate_authorize("deleteFile", target, GateActor::Agent);
    assert_eq!(halting.decision, Decision::Denied);
    loop_state_impl().halt_request_id.expect("halt id")
}

#[test]
fn w3c5_probe_none_root_timeout_sweep_and_resume_after_halt() {
    let _serial = gate_test_serial();
    let _restore = GateRootRestore::capture();
    let tmp = TempDirGuard::new("core");

    // 1) `ACTIVE_ROOT = None` + `HALTED_HINT = false` hits `active_gate_project_root()?` (L451).
    *crate::err_ctx::rwlock_write_recover(&ACTIVE_ROOT) = None;
    HALTED_HINT.store(false, Ordering::Release);
    assert!(probe_disk_halt_outside_lock(true).is_none());

    // 2) `sweep_timeouts_impl` pushes expired request id to `timed_out` (L610).
    set_gate_project_root(tmp.path().to_path_buf());
    __reset_state_for_test();
    let req = gate_authorize("deleteFile", "book/ch.md", GateActor::Agent);
    assert_eq!(req.decision, Decision::RequireConfirm);
    let req_id = req.request_id.expect("pending request id");
    let expired = sweep_timeouts_impl(now_ms() + GATE_TIMEOUT_MS + 1);
    assert!(expired.contains(&req_id), "{expired:?}");

    // 3) `resume_after_halt_impl` happy path (L985) and pre-removed `gate-halt.json` (L976).
    let halt_id = trip_halt("output/halt-a.bin");
    let resumed = resolve_impl(&halt_id, Decision::ResumeAfterHalt, "ok").expect("resume ok");
    assert_eq!(resumed.decision, Decision::ResumeAfterHalt);

    let halt_id_2 = trip_halt("output/halt-b.bin");
    let _ = std::fs::remove_file(halt_path(tmp.path()));
    let resumed_missing =
        resolve_impl(&halt_id_2, Decision::ResumeAfterHalt, "ok").expect("resume missing file");
    assert_eq!(resumed_missing.decision, Decision::ResumeAfterHalt);
}

#[tokio::test]
async fn w3c5_confirm_gate_resolve_async_paths() {
    let _serial = gate_test_serial_async().await;
    let _restore = GateRootRestore::capture();
    let tmp = TempDirGuard::new("async");
    set_gate_project_root(tmp.path().to_path_buf());
    __reset_state_for_test();

    let pending = gate_authorize("deleteFile", "book/ch-async.md", GateActor::Agent);
    assert_eq!(pending.decision, Decision::RequireConfirm);
    let req_id_bad = pending.request_id.expect("pending id");

    assert!(
        confirm_gate_resolve(req_id_bad, Decision::RequireConfirm, None)
            .await
            .is_err()
    );
    let pending2 = gate_authorize("deleteFile", "book/ch-async-2.md", GateActor::Agent);
    assert_eq!(pending2.decision, Decision::RequireConfirm);
    let req_id = pending2.request_id.expect("pending2 id");
    let allowed = confirm_gate_resolve(req_id, Decision::Allowed, Some("ok".to_string()))
        .await
        .expect("allow pending request");
    assert_eq!(allowed.decision, Decision::Allowed);

    let halt_id = trip_halt("output/halt-async.bin");
    let resumed = confirm_gate_resolve(halt_id, Decision::ResumeAfterHalt, None)
        .await
        .expect("resume halt async");
    assert_eq!(resumed.decision, Decision::ResumeAfterHalt);
}
