// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_os_vault_nonexistent_read_and_delete_when_store_available() {
    if keyring::Entry::store_status().is_ok() {
        let vault = OsVault;
        let account = format!("niko-buddy:w3c5-probe-{}", uuid::Uuid::new_v4().simple());
        // Read-only probe on a guaranteed nonexistent UUID key (never calls set).
        if let Ok(val) = vault.get(VAULT_SERVICE, &account) {
            assert!(val.is_none());
        }
        // Delete on a guaranteed nonexistent UUID key hits Err(NoEntry) => Ok(false) (L69) or Err(e) (L70).
        if let Ok(deleted) = vault.delete(VAULT_SERVICE, &account) {
            assert!(!deleted);
        }
    }
}
