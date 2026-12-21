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

#[test]
fn w3c6_disk_halt_probe_persist_failures_and_rootless_resume() {
    struct FullGateRestore {
        root: Option<PathBuf>,
        root_canon: Option<PathBuf>,
        active: Option<ActiveRootCache>,
        halted: bool,
    }
    impl Drop for FullGateRestore {
        fn drop(&mut self) {
            {
                let mut g = lock_recover(state());
                g.root = self.root.take();
                g.root_canon = self.root_canon.take();
            }
            *crate::err_ctx::rwlock_write_recover(&ACTIVE_ROOT) = self.active.take();
            HALTED_HINT.store(self.halted, Ordering::Release);
            __reset_state_for_test();
        }
    }

    let _serial = gate_test_serial();
    let _restore = {
        let g = lock_recover(state());
        FullGateRestore {
            root: g.root.clone(),
            root_canon: g.root_canon.clone(),
            active: crate::err_ctx::rwlock_read_recover(&ACTIVE_ROOT).clone(),
            halted: HALTED_HINT.load(Ordering::Acquire),
        }
    };

    // 1) Corrupt/external gate-halt.json picked up while HALTED_HINT=false (L474/L490).
    let tmp_disk = TempDirGuard::new("disk-halt");
    set_gate_project_root(tmp_disk.path().to_path_buf());
    __reset_state_for_test();
    let hp = halt_path(tmp_disk.path());
    std::fs::create_dir_all(hp.parent().expect("audit dir")).expect("mkdir audit");
    std::fs::write(&hp, b"{corrupt-json").expect("write corrupt halt");
    HALTED_HINT.store(false, Ordering::Release);
    invalidate_clean_halt_probe_cache();
    assert!(loop_state_impl().halted);

    // 2) persist_halt_to_disk atomic write failure when gate-halt.json is a directory (L508).
    let tmp_dir_halt = TempDirGuard::new("dir-halt");
    set_gate_project_root(tmp_dir_halt.path().to_path_buf());
    __reset_state_for_test();
    std::fs::create_dir_all(halt_path(tmp_dir_halt.path())).expect("mkdir halt blocker");
    for _ in 0..LOOP_THRESHOLD {
        let _ = detect_tool_loop("dir-halt-key", now_ms());
    }
    assert!(loop_state_impl().halted);

    // 3) persist_halt_to_disk create_dir_all failure when `.novel` is a regular file (L499).
    let tmp_file_novel = TempDirGuard::new("file-novel");
    set_gate_project_root(tmp_file_novel.path().to_path_buf());
    __reset_state_for_test();
    std::fs::write(tmp_file_novel.path().join(".novel"), b"not-a-dir").expect("write .novel");
    for _ in 0..LOOP_THRESHOLD {
        let _ = detect_tool_loop("file-novel-key", now_ms());
    }
    assert!(loop_state_impl().halted);

    // 4) Rootless detect_tool_loop (L555) and resume_after_halt_impl (L985).
    {
        let mut g = lock_recover(state());
        g.root = None;
        g.root_canon = None;
        g.halt = None;
        g.events.clear();
    }
    *crate::err_ctx::rwlock_write_recover(&ACTIVE_ROOT) = None;
    HALTED_HINT.store(false, Ordering::Release);
    invalidate_clean_halt_probe_cache();
    for _ in 0..LOOP_THRESHOLD {
        let _ = detect_tool_loop("rootless-key", now_ms());
    }
    let halt_id = loop_state_impl().halt_request_id.expect("rootless halt id");
    let resumed =
        resolve_impl(&halt_id, Decision::ResumeAfterHalt, "ok").expect("rootless resume ok");
    assert_eq!(resumed.decision, Decision::ResumeAfterHalt);
}

#[test]
fn w3c6_confirm_gate_commands_via_mock_ipc() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _global = global_test_serial();
    let _restore = GateRootRestore::capture();
    let tmp = TempDirGuard::new("ipc");
    set_gate_project_root(tmp.path().to_path_buf());
    __reset_state_for_test();

    let (_app, win) = build_mock_app(|b| {
        b.invoke_handler(tauri::generate_handler![
            confirm_gate_classify,
            confirm_gate_pending,
            confirm_gate_resolve,
            confirm_gate_loop_state
        ])
    });

    let cls = invoke_ipc_json(
        &win,
        "confirm_gate_classify",
        serde_json::json!({
            "op": "deleteFile",
            "target": "book/ch-ipc.md",
            "actor": "agent"
        }),
    )
    .expect("classify ipc");
    assert_eq!(cls, serde_json::json!("require_confirm"));

    let _ =
        invoke_ipc_json(&win, "confirm_gate_pending", serde_json::json!({})).expect("pending ipc");
    let _ = invoke_ipc_json(&win, "confirm_gate_loop_state", serde_json::json!({}))
        .expect("loop state ipc");

    let pending = gate_authorize("deleteFile", "book/ch-ipc.md", GateActor::Agent);
    let req_id = pending.request_id.expect("request id");
    let resolved = invoke_ipc_json(
        &win,
        "confirm_gate_resolve",
        serde_json::json!({
            "requestId": req_id,
            "decision": "denied",
            "note": "w3c6"
        }),
    )
    .expect("resolve ipc");
    assert_eq!(resolved["decision"], serde_json::json!("denied"));

    // Cover Tauri command deserialization error arm for `confirm_gate_resolve`.
    assert!(invoke_ipc_json(&win, "confirm_gate_resolve", serde_json::json!({})).is_err());
    assert!(invoke_ipc_json(
        &win,
        "confirm_gate_resolve",
        serde_json::json!({
            "requestId": "missing",
            "decision": "not_a_valid_decision"
        })
    )
    .is_err());
}
