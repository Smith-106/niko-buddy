// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_os_keyring_readonly_probe_when_store_available() {
    let backend = OsKeyringBackend;
    if backend.available() {
        let probe_account = format!("w3c5-probe-{}", uuid::Uuid::new_v4().simple());
        // Read-only / nonexistent delete probe (never calls set on real OS keyring).
        if let Ok(val) = backend.get("nb:w3c5-probe", &probe_account) {
            assert!(val.is_none());
        }
        if let Ok(deleted) = backend.delete("nb:w3c5-probe", &probe_account) {
            assert!(!deleted);
        }
    }
}

#[test]
fn w3c5_resolve_target_nb_ref_and_legacy_prefix_edges() {
    // Exercises L260/L273 valid branches with distinct primary and legacy prefixes.
    let target = resolve_target_with_prefixes(
        "ignored",
        "nb:webdav:proj-w3c5",
        "primary16",
        Some("legacy16"),
    )
    .expect("valid nb:webdav ref should resolve");
    assert_eq!(target.service, "nb:webdav");
    assert_eq!(target.logical_account, "proj-w3c5");
    assert_eq!(target.bound_account, "primary16:proj-w3c5");
    assert_eq!(
        target.legacy_bound_account.as_deref(),
        Some("legacy16:proj-w3c5")
    );

    // Invalid domain inside nb: ref hits L260 error path via resolve_credential_ref.
    let err = resolve_target_with_prefixes("ignored", "nb:bad.domain:acct", "p", None)
        .map(|_| ())
        .expect_err("invalid domain must fail");
    assert!(err.contains("[a-z0-9_-]"), "{err}");
}
