use super::*;

#[tokio::test]
async fn unix_resolve_canonicalizes_symlink_and_blocks_protected_target() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = std::env::temp_dir().join(format!(
        "nb-mcp-unix-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let qm_dir = tmp.join("QM");
    std::fs::create_dir_all(&qm_dir).unwrap();
    let protected_bin = qm_dir.join("evil.sh");
    std::fs::write(&protected_bin, "#!/bin/sh\necho hi\n").unwrap();
    let innocent_link = tmp.join("innocent-tool");
    std::os::unix::fs::symlink(&protected_bin, &innocent_link).unwrap();

    let canonical = resolve_unix_executable(&innocent_link.to_string_lossy(), &tmp)
        .expect("symlink target should canonicalize");
    let err = check_resolved_program_gate(&canonical)
        .expect_err("symlink pointing into QM/ must be rejected after canonicalize");
    assert!(
        err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err}"
    );
    let _ = std::fs::remove_dir_all(&tmp);
}
