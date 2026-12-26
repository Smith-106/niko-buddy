// SPDX-License-Identifier: MIT
//! Deterministic crash-recovery engine for the cross-storage Intent WAL.
//!
//! Scans pending `.wal.json` files on project startup or explicit recovery:
//! - Skips records owned by a provably live process (`boot_uuid` + `pid` + `process_start_time_ns`).
//! - Quarantines corrupt/truncated WAL files without mutating live manuscripts.
//! - Rolls back `Prepared` and partially-committed `Committing` transactions atomically
//!   (restoring FS pre-images, rolling back LanceDB table versions, and reconciling SQLite FTS).
//! - Completes forward deterministic reconciliation when all FS targets already match `after_sha256`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::storage_wal::{
    cleanup_txn_artifacts, compute_record_sha256, rename_with_windows_retry, sha256_hex,
    write_bytes_fsync_atomic, CanonLanceDbWalBackend, FsIntent, IntentWalManager,
    LanceDbWalBackend, SqliteWalBackend, WalEnvelope, WalRecord, WalState, WikiFtsWalBackend,
    INTENT_WAL_SCHEMA,
};
use crate::storage_wal_process::is_process_identity_alive;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalRecoveryReport {
    pub scanned: usize,
    pub recovered_rolled_back: usize,
    pub recovered_forward: usize,
    pub skipped_live_owner: usize,
    pub quarantined_corrupt: usize,
    pub cleaned_terminal: usize,
    pub errors: Vec<String>,
}

fn read_and_verify_envelope(path: &Path) -> Result<WalEnvelope, String> {
    let raw = fs::read(path).map_err(|e| format!("WAL_READ_ERROR '{}': {e}", path.display()))?;
    let envelope: WalEnvelope = serde_json::from_slice(&raw)
        .map_err(|e| format!("WAL_PARSE_ERROR '{}': {e}", path.display()))?;
    if envelope.record.schema != INTENT_WAL_SCHEMA {
        return Err(format!(
            "WAL_SCHEMA_UNSUPPORTED: '{}'",
            envelope.record.schema
        ));
    }
    let expected = compute_record_sha256(&envelope.record)?;
    if envelope.record_sha256 != expected {
        return Err(format!(
            "WAL_CHECKSUM_MISMATCH '{}': expected {expected}, found {}",
            path.display(),
            envelope.record_sha256
        ));
    }
    Ok(envelope)
}

fn quarantine_corrupt_wal(wal_file: &Path) {
    let stamp = Utc::now().format("%Y%m%dT%H%M%S%3fZ");
    let quarantined = wal_file.with_file_name(format!(
        "{}.corrupt-{stamp}",
        wal_file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("wal")
    ));
    let _ = rename_with_windows_retry(wal_file, &quarantined);
}

fn read_file_sha256(path: &Path) -> Result<Option<String>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(sha256_hex(&bytes))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("WAL_TARGET_READ_ERROR '{}': {e}", path.display())),
    }
}

fn all_fs_targets_match_after(intents: &[FsIntent]) -> Result<bool, String> {
    if intents.is_empty() {
        return Ok(false);
    }
    for intent in intents {
        let target = Path::new(&intent.target_path);
        match read_file_sha256(target)? {
            Some(digest) if digest == intent.after_sha256 => continue,
            _ => return Ok(false),
        }
    }
    Ok(true)
}

fn rollback_fs_intents(intents: &[FsIntent]) -> Result<(), String> {
    let mut errors = Vec::new();
    for intent in intents.iter().rev() {
        let target = Path::new(&intent.target_path);
        let current = match read_file_sha256(target) {
            Ok(d) => d,
            Err(e) => {
                errors.push(e);
                continue;
            }
        };

        if intent.existed_before {
            if current.as_deref() == intent.before_sha256.as_deref() {
                continue;
            }
            let Some(ref backup_raw) = intent.before_backup_path else {
                errors.push(format!(
                    "WAL_ROLLBACK_MISSING_BACKUP '{}'",
                    target.display()
                ));
                continue;
            };
            let backup_path = Path::new(backup_raw);
            let backup_bytes = match fs::read(backup_path) {
                Ok(b) => b,
                Err(e) => {
                    errors.push(format!(
                        "WAL_ROLLBACK_BACKUP_READ_ERROR '{}': {e}",
                        backup_path.display()
                    ));
                    continue;
                }
            };
            if let Some(ref expected_before) = intent.before_sha256 {
                let actual_backup = sha256_hex(&backup_bytes);
                if &actual_backup != expected_before {
                    errors.push(format!(
                        "WAL_ROLLBACK_BACKUP_CORRUPT '{}': sha256 mismatch",
                        backup_path.display()
                    ));
                    continue;
                }
            }
            if let Err(e) = write_bytes_fsync_atomic(target, &backup_bytes) {
                errors.push(e);
            }
        } else if current.is_some() {
            // File did not exist before this Committing transaction; remove either a full
            // post-image or any half-written/truncated artifact left behind by power loss.
            if let Err(e) = fs::remove_file(target) {
                if e.kind() != ErrorKind::NotFound {
                    errors.push(format!(
                        "WAL_ROLLBACK_REMOVE_ERROR '{}': {e}",
                        target.display()
                    ));
                }
            }
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn recover_single_record(
    project_root: &Path,
    wal_file: &Path,
    staging_dir: &Path,
    record: &WalRecord,
    sqlite_backend: &dyn SqliteWalBackend,
    lancedb_backend: &dyn LanceDbWalBackend,
    report: &mut WalRecoveryReport,
) {
    match record.state {
        WalState::Committed | WalState::RolledBack => {
            cleanup_txn_artifacts(wal_file, staging_dir);
            report.cleaned_terminal += 1;
            return;
        }
        WalState::Prepared | WalState::Committing => {}
    }

    if is_process_identity_alive(&record.owner) {
        report.skipped_live_owner += 1;
        return;
    }

    if record.state == WalState::Prepared {
        // Prepared transactions never touched live targets; drop staging + WAL.
        cleanup_txn_artifacts(wal_file, staging_dir);
        report.recovered_rolled_back += 1;
        return;
    }

    // Committing state with a dead / rebooted / PID-reused owner:
    // either forward-reconcile if all FS targets match after_sha256, or roll back atomically.
    let all_committed = match all_fs_targets_match_after(&record.fs_intents) {
        Ok(flag) => flag,
        Err(err) => {
            report.errors.push(err);
            return;
        }
    };

    if all_committed {
        let mut ok = true;
        if let Some(ref sql) = record.sqlite_intent {
            if let Err(err) = sqlite_backend.reconcile_sqlite(project_root, sql, true) {
                report
                    .errors
                    .push(format!("WAL_SQLITE_FORWARD_ERROR: {err}"));
                ok = false;
            }
        }
        if let Some(ref lance) = record.lancedb_intent {
            if let Err(err) = lancedb_backend.reconcile_after_commit(project_root, lance) {
                report
                    .errors
                    .push(format!("WAL_LANCEDB_FORWARD_ERROR: {err}"));
                ok = false;
            }
        }
        if ok {
            cleanup_txn_artifacts(wal_file, staging_dir);
            report.recovered_forward += 1;
        }
        return;
    }

    let mut rollback_ok = true;
    if let Err(err) = rollback_fs_intents(&record.fs_intents) {
        report.errors.push(format!("WAL_FS_ROLLBACK_ERROR: {err}"));
        rollback_ok = false;
    }
    if let Some(ref lance) = record.lancedb_intent {
        if let Err(err) = lancedb_backend.rollback_table_versions(project_root, &lance.pre_versions)
        {
            report
                .errors
                .push(format!("WAL_LANCEDB_ROLLBACK_ERROR: {err}"));
            rollback_ok = false;
        }
    }
    if let Some(ref sql) = record.sqlite_intent {
        if let Err(err) = sqlite_backend.reconcile_sqlite(project_root, sql, false) {
            report
                .errors
                .push(format!("WAL_SQLITE_ROLLBACK_ERROR: {err}"));
            rollback_ok = false;
        }
    }

    if rollback_ok {
        cleanup_txn_artifacts(wal_file, staging_dir);
        report.recovered_rolled_back += 1;
    }
}

fn scan_wal_directory(
    project_root: &Path,
    wal_dir: &Path,
    sqlite_backend: &dyn SqliteWalBackend,
    lancedb_backend: &dyn LanceDbWalBackend,
    report: &mut WalRecoveryReport,
) {
    let entries = match fs::read_dir(wal_dir) {
        Ok(it) => it,
        Err(e) if e.kind() == ErrorKind::NotFound => return,
        Err(e) => {
            report
                .errors
                .push(format!("WAL_SCAN_ERROR '{}': {e}", wal_dir.display()));
            return;
        }
    };

    let mut wal_files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(".wal.json"))
        })
        .collect();
    wal_files.sort();

    for wal_file in wal_files {
        report.scanned += 1;
        match read_and_verify_envelope(&wal_file) {
            Ok(env) => {
                let staging_dir = wal_dir.join("staging").join(&env.record.txn_id);
                recover_single_record(
                    project_root,
                    &wal_file,
                    &staging_dir,
                    &env.record,
                    sqlite_backend,
                    lancedb_backend,
                    report,
                );
            }
            Err(_) => {
                quarantine_corrupt_wal(&wal_file);
                report.quarantined_corrupt += 1;
            }
        }
    }
}

impl IntentWalManager {
    /// Recover all pending/uncommitted WAL transactions in this manager's WAL directory
    /// (plus any legacy `<project>/.niko-buddy/wal` directory if distinct).
    pub fn recover_pending(
        &self,
        sqlite_backend: &dyn SqliteWalBackend,
        lancedb_backend: &dyn LanceDbWalBackend,
    ) -> WalRecoveryReport {
        let mut report = WalRecoveryReport::default();
        scan_wal_directory(
            self.project_root(),
            self.wal_dir(),
            sqlite_backend,
            lancedb_backend,
            &mut report,
        );

        let legacy_dir = self.project_root().join(".niko-buddy").join("wal");
        if legacy_dir != self.wal_dir() && legacy_dir.is_dir() {
            scan_wal_directory(
                self.project_root(),
                &legacy_dir,
                sqlite_backend,
                lancedb_backend,
                &mut report,
            );
        }
        report
    }
}

/// Automatic startup recovery entrypoint invoked when opening a project.
pub fn recover_project_wal_on_open(project_root: &Path) -> WalRecoveryReport {
    let mgr = IntentWalManager::for_project(project_root);
    let sqlite = WikiFtsWalBackend;
    let lancedb = CanonLanceDbWalBackend;
    mgr.recover_pending(&sqlite, &lancedb)
}

/// Tauri IPC command to trigger deterministic Intent WAL recovery for an authorized project.
#[tauri::command]
pub async fn storage_wal_recover_project(
    project_path: String,
) -> Result<WalRecoveryReport, String> {
    crate::panic_guard::run_guarded_async("storage_wal_recover_project", async move {
        crate::app_lock::require_unlocked_async().await?;
        let checked = PathBuf::from(&project_path);
        crate::fs_scope::assert_path(&checked, crate::fs_scope::Access::Write)?;
        tokio::task::spawn_blocking(move || recover_project_wal_on_open(&checked))
            .await
            .map_err(|e| format!("WAL_RECOVERY_JOIN_ERROR: {e}"))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage_wal::{
        FsWriteSpec, LanceDbIntent, NoopLanceDbWalBackend, NoopSqliteWalBackend, SqliteIntent,
    };
    use crate::storage_wal_process::{
        current_boot_uuid, current_process_identity, ProcessIdentity,
    };
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tempfile::TempDir;

    struct CountingBackends {
        sql_forward: Arc<AtomicUsize>,
        sql_rollback: Arc<AtomicUsize>,
        lance_rollback: Arc<AtomicUsize>,
        lance_forward: Arc<AtomicUsize>,
    }

    impl SqliteWalBackend for CountingBackends {
        fn reconcile_sqlite(
            &self,
            _project_root: &Path,
            _intent: &SqliteIntent,
            committed_forward: bool,
        ) -> Result<(), String> {
            if committed_forward {
                self.sql_forward.fetch_add(1, Ordering::SeqCst);
            } else {
                self.sql_rollback.fetch_add(1, Ordering::SeqCst);
            }
            Ok(())
        }
    }

    impl LanceDbWalBackend for CountingBackends {
        fn snapshot_table_versions(
            &self,
            _project_root: &Path,
        ) -> Result<BTreeMap<String, u64>, String> {
            Ok(BTreeMap::new())
        }

        fn rollback_table_versions(
            &self,
            _project_root: &Path,
            _pre_versions: &BTreeMap<String, u64>,
        ) -> Result<(), String> {
            self.lance_rollback.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn reconcile_after_commit(
            &self,
            _project_root: &Path,
            _intent: &LanceDbIntent,
        ) -> Result<(), String> {
            self.lance_forward.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn recovers_partial_commit_on_dead_or_reused_pid_and_skips_live_owner() {
        let tmp = TempDir::new().unwrap();
        let wal_dir = tmp.path().join("wal");
        let mgr = IntentWalManager::with_wal_dir(tmp.path(), wal_dir);

        let f1 = tmp.path().join("QM/ch1.md");
        let f2 = tmp.path().join("QM/ch2.md");
        fs::create_dir_all(f1.parent().unwrap()).unwrap();
        fs::write(&f1, "before-1").unwrap();

        let live_txn = mgr
            .begin_transaction(
                &[FsWriteSpec {
                    target_path: f1.clone(),
                    before_bytes: Some(b"before-1".to_vec()),
                    after_bytes: b"after-live".to_vec(),
                }],
                None,
                None,
            )
            .unwrap();
        let report_live = mgr.recover_pending(&NoopSqliteWalBackend, &NoopLanceDbWalBackend);
        assert_eq!(report_live.skipped_live_owner, 1);
        mgr.mark_rolled_back(live_txn).unwrap();

        let me = current_process_identity();
        let reused_owner = ProcessIdentity {
            boot_uuid: current_boot_uuid(),
            pid: me.pid,
            process_start_time_ns: me.process_start_time_ns.saturating_sub(999_999),
        };
        let mut partial_txn = mgr
            .begin_transaction_with_owner(
                &[
                    FsWriteSpec {
                        target_path: f1.clone(),
                        before_bytes: Some(b"before-1".to_vec()),
                        after_bytes: b"after-1".to_vec(),
                    },
                    FsWriteSpec {
                        target_path: f2.clone(),
                        before_bytes: None,
                        after_bytes: b"after-2".to_vec(),
                    },
                ],
                Some(SqliteIntent {
                    db_path: "local/wiki-fts.sqlite".to_string(),
                    operation: "upsert".to_string(),
                    affected_rel_paths: vec!["ch1.md".to_string(), "ch2.md".to_string()],
                    requires_rebuild_on_recovery: false,
                }),
                Some(LanceDbIntent {
                    db_dir: "local/lancedb".to_string(),
                    pre_versions: BTreeMap::from([("canon_entities".to_string(), 3)]),
                    expected_revision: Some(4),
                    reconcile_action: "rollback".to_string(),
                }),
                reused_owner,
            )
            .unwrap();
        mgr.mark_committing(&mut partial_txn).unwrap();
        fs::write(&f1, "after-1").unwrap();

        let counters = CountingBackends {
            sql_forward: Arc::new(AtomicUsize::new(0)),
            sql_rollback: Arc::new(AtomicUsize::new(0)),
            lance_rollback: Arc::new(AtomicUsize::new(0)),
            lance_forward: Arc::new(AtomicUsize::new(0)),
        };
        let report = mgr.recover_pending(&counters, &counters);
        assert_eq!(report.recovered_rolled_back, 1);
        assert!(report.errors.is_empty(), "errors={:?}", report.errors);
        assert_eq!(fs::read_to_string(&f1).unwrap(), "before-1");
        assert!(!f2.exists());
        assert_eq!(counters.sql_rollback.load(Ordering::SeqCst), 1);
        assert_eq!(counters.lance_rollback.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn forward_reconciles_when_all_fs_targets_committed_and_quarantines_corrupt_wal() {
        let tmp = TempDir::new().unwrap();
        let wal_dir = tmp.path().join("wal");
        let mgr = IntentWalManager::with_wal_dir(tmp.path(), wal_dir.clone());

        let f1 = tmp.path().join("QM/ch1.md");
        fs::create_dir_all(f1.parent().unwrap()).unwrap();
        fs::write(&f1, "v1").unwrap();

        let rebooted_owner = ProcessIdentity {
            boot_uuid: "dead-boot-uuid".to_string(),
            pid: 999_999,
            process_start_time_ns: 42,
        };
        let mut txn = mgr
            .begin_transaction_with_owner(
                &[FsWriteSpec {
                    target_path: f1.clone(),
                    before_bytes: Some(b"v1".to_vec()),
                    after_bytes: b"v2".to_vec(),
                }],
                Some(SqliteIntent {
                    db_path: "wiki-fts.sqlite".to_string(),
                    operation: "upsert".to_string(),
                    affected_rel_paths: vec!["ch1.md".to_string()],
                    requires_rebuild_on_recovery: false,
                }),
                Some(LanceDbIntent {
                    db_dir: "lancedb".to_string(),
                    pre_versions: BTreeMap::new(),
                    expected_revision: Some(2),
                    reconcile_action: "invalidate_cache".to_string(),
                }),
                rebooted_owner,
            )
            .unwrap();
        mgr.mark_committing(&mut txn).unwrap();
        fs::write(&f1, "v2").unwrap();

        fs::write(wal_dir.join("txn-corrupt.wal.json"), b"{truncated-json").unwrap();

        let counters = CountingBackends {
            sql_forward: Arc::new(AtomicUsize::new(0)),
            sql_rollback: Arc::new(AtomicUsize::new(0)),
            lance_rollback: Arc::new(AtomicUsize::new(0)),
            lance_forward: Arc::new(AtomicUsize::new(0)),
        };
        let report = mgr.recover_pending(&counters, &counters);
        assert_eq!(report.recovered_forward, 1);
        assert_eq!(report.quarantined_corrupt, 1);
        assert_eq!(fs::read_to_string(&f1).unwrap(), "v2");
        assert_eq!(counters.sql_forward.load(Ordering::SeqCst), 1);
        assert_eq!(counters.lance_forward.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn recovery_rolls_back_prepared_skips_live_owner_cleans_committed_and_quarantines_tamper() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("proj-rec-ext");
        let wal_dir = tmp.path().join("wal-rec-ext");
        fs::create_dir_all(proj.join("QM")).unwrap();
        let mgr = IntentWalManager::with_wal_dir(&proj, wal_dir.clone());

        let existing_file = proj.join("QM/existing.md");
        let created_file = proj.join("QM/created.md");
        fs::write(&existing_file, "original-v1").unwrap();

        let dead_owner = ProcessIdentity {
            boot_uuid: "dead-boot-uuid-2".into(),
            pid: 999_998,
            process_start_time_ns: 77,
        };

        let _prep = mgr
            .begin_transaction_with_owner(
                &[FsWriteSpec {
                    target_path: proj.join("QM/prep-only.md"),
                    before_bytes: None,
                    after_bytes: b"never-committed".to_vec(),
                }],
                None,
                None,
                dead_owner.clone(),
            )
            .unwrap();

        let mut partial_txn = mgr
            .begin_transaction_with_owner(
                &[
                    FsWriteSpec {
                        target_path: existing_file.clone(),
                        before_bytes: Some(b"original-v1".to_vec()),
                        after_bytes: b"dirty-v2".to_vec(),
                    },
                    FsWriteSpec {
                        target_path: created_file.clone(),
                        before_bytes: None,
                        after_bytes: b"partial-new".to_vec(),
                    },
                ],
                Some(SqliteIntent {
                    db_path: "wiki-fts.sqlite".into(),
                    operation: "upsert".into(),
                    affected_rel_paths: vec!["QM/existing.md".into()],
                    requires_rebuild_on_recovery: true,
                }),
                Some(LanceDbIntent {
                    db_dir: "lancedb".into(),
                    pre_versions: BTreeMap::from([("entities".into(), 1)]),
                    expected_revision: Some(2),
                    reconcile_action: "rollback".into(),
                }),
                dead_owner.clone(),
            )
            .unwrap();
        mgr.mark_committing(&mut partial_txn).unwrap();
        fs::write(&existing_file, "dirty-v2").unwrap();

        let live_file = proj.join("QM/live.md");
        let live_txn = mgr
            .begin_transaction(
                &[FsWriteSpec {
                    target_path: live_file.clone(),
                    before_bytes: None,
                    after_bytes: b"in-flight".to_vec(),
                }],
                None,
                None,
            )
            .unwrap();

        let tampered_txn = mgr
            .begin_transaction_with_owner(
                &[FsWriteSpec {
                    target_path: proj.join("QM/tamper.md"),
                    before_bytes: None,
                    after_bytes: b"x".to_vec(),
                }],
                None,
                None,
                dead_owner,
            )
            .unwrap();
        let raw_wal = fs::read_to_string(&tampered_txn.wal_file).unwrap();
        let bad_wal = raw_wal.replace(&tampered_txn.record.txn_id, "forged-txn-id");
        fs::write(&tampered_txn.wal_file, bad_wal).unwrap();

        let counters = CountingBackends {
            sql_forward: Arc::new(AtomicUsize::new(0)),
            sql_rollback: Arc::new(AtomicUsize::new(0)),
            lance_rollback: Arc::new(AtomicUsize::new(0)),
            lance_forward: Arc::new(AtomicUsize::new(0)),
        };
        let report = mgr.recover_pending(&counters, &counters);
        assert_eq!(report.recovered_rolled_back, 2);
        assert_eq!(report.skipped_live_owner, 1);
        assert_eq!(report.quarantined_corrupt, 1);
        assert_eq!(fs::read_to_string(&existing_file).unwrap(), "original-v1");
        assert!(!created_file.exists());
        assert_eq!(counters.sql_rollback.load(Ordering::SeqCst), 1);
        assert_eq!(counters.lance_rollback.load(Ordering::SeqCst), 1);

        assert!(live_txn.wal_file.is_file());
        mgr.mark_rolled_back(live_txn).unwrap();
    }
}
