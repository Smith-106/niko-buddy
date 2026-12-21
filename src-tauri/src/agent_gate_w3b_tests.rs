// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-gate-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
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

fn reset_with_root(root: PathBuf) {
    set_gate_project_root(root);
    __reset_state_for_test();
}

#[test]
fn rebuild_class_as_str_covers_all_variants() {
    assert_eq!(RebuildClass::Rebuildable.as_str(), "rebuildable");
    assert_eq!(
        RebuildClass::DerivedRebuildable.as_str(),
        "derived_rebuildable"
    );
    assert_eq!(RebuildClass::Irreversible.as_str(), "irreversible");
}

#[test]
fn read_and_persist_halt_fail_closed_on_fs_errors() {
    let _serial = gate_test_serial();
    let tmp = TempDirGuard::new("halt-io");

    // 1) gate-halt.json is a directory -> read error fail-closed halt.
    let audit_dir = tmp.path().join(".novel/audit");
    std::fs::create_dir_all(audit_dir.join("gate-halt.json")).expect("mkdir halt dir");
    let unreadable = read_halt_from_disk(tmp.path()).expect("unreadable halt returns Some");
    assert_eq!(unreadable.fingerprint, "halt-file-unreadable");

    // persist_halt_to_disk fails atomic write when target is a directory.
    let epoch = HALT_EPOCH.load(Ordering::Acquire);
    persist_halt_to_disk(tmp.path(), &unreadable, epoch);

    // 2) Corrupt JSON -> fail-closed halt.
    let tmp2 = TempDirGuard::new("halt-corrupt");
    std::fs::create_dir_all(tmp2.path().join(".novel/audit")).expect("mkdir audit");
    std::fs::write(tmp2.path().join(".novel/audit/gate-halt.json"), "{broken").unwrap();
    let corrupt = read_halt_from_disk(tmp2.path()).expect("corrupt halt returns Some");
    assert_eq!(corrupt.fingerprint, "halt-file-corrupt");

    // 3) .novel/audit is a regular file -> create_dir_all error in persist_halt_to_disk.
    let tmp3 = TempDirGuard::new("audit-file");
    std::fs::create_dir_all(tmp3.path().join(".novel")).expect("mkdir .novel");
    std::fs::write(tmp3.path().join(".novel/audit"), b"blocker").unwrap();
    persist_halt_to_disk(tmp3.path(), &corrupt, epoch);
}

#[test]
fn probe_apply_detect_loop_and_expired_grant_paths() {
    let _serial = gate_test_serial();
    let tmp = TempDirGuard::new("loop-grant");
    std::fs::create_dir_all(tmp.path().join(".novel/audit")).expect("mkdir audit");
    reset_with_root(tmp.path().to_path_buf());

    // Bypass clean TTL when no halt file exists records clean probe cache.
    assert!(probe_disk_halt_outside_lock(true).is_none());

    // Seed corrupt halt file on disk and apply via probe_disk_halt_outside_lock + apply_disk_halt_probe.
    std::fs::write(tmp.path().join(".novel/audit/gate-halt.json"), "{bad-json").unwrap();
    let probe = probe_disk_halt_outside_lock(true);
    assert!(probe.is_some());
    {
        let mut g = lock_recover(state());
        apply_disk_halt_probe(&mut g, probe);
        assert!(g.halt.is_some());
    }

    // Already halted -> detect_tool_loop short-circuits to true.
    assert!(detect_tool_loop("fp-already", now_ms()));

    // Clear disk + state, then trip loop via detect_tool_loop with active root.
    let _ = std::fs::remove_file(tmp.path().join(".novel/audit/gate-halt.json"));
    reset_with_root(tmp.path().to_path_buf());
    let now = now_ms();
    for _ in 0..(LOOP_THRESHOLD - 1) {
        assert!(!detect_tool_loop("fp-trip", now));
    }
    assert!(detect_tool_loop("fp-trip", now));

    // Clean halt state and verify expired grant is removed during evaluate_gate_locked.
    let _ = std::fs::remove_file(tmp.path().join(".novel/audit/gate-halt.json"));
    reset_with_root(tmp.path().to_path_buf());
    let target = "output/irreversible-w3b.bin";
    let key = fingerprint("deleteFile", target);
    {
        let mut g = lock_recover(state());
        g.grants.insert(key.clone(), now.saturating_sub(1));
        let (_audit, _persist, outcome) =
            evaluate_gate_locked(&mut g, "deleteFile", target, GateActor::Agent, now);
        assert_eq!(outcome.decision, Decision::RequireConfirm);
        assert!(!g.grants.contains_key(&key));
    }

    // Resume errors: wrong request_id while halted, and no halted loop after reset.
    assert!((0..16).any(|_| detect_tool_loop("fp-resume", now)));
    assert!(resume_after_halt_impl("wrong-id", now, None).is_err());
    let _ = std::fs::remove_file(tmp.path().join(".novel/audit/gate-halt.json"));
    __reset_state_for_test();
    assert!(resume_after_halt_impl("any-id", now, None).is_err());
}
