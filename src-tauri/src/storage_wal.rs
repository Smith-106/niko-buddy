// SPDX-License-Identifier: MIT
//! Cross-storage Intent WAL covering FS + SQLite + LanceDB abstract interfaces.
//!
//! Guarantees RPO = 0 and zero half-baked artifacts across power loss / process crash:
//! 1. Captures pre-commit backups (`before_backup_path` + `before_sha256`) and staged target
//!    payloads (`staged_path` + `after_sha256`), fsyncing all staged files before writing WAL.
//! 2. Persists a self-checksummed WAL envelope (`record_sha256`) tagged with `ProcessIdentity`
//!    (`boot_uuid` + `pid` + `process_start_time_ns`) to eliminate PID-reuse false positives.
//! 3. Supports deterministic rollback or forward reconciliation across FS, SQLite FTS5
//!    (preserving `rusqlite` WAL), and LanceDB (`checkout(pre_version) + restore()`).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::local_index_store;
use crate::storage_wal_process::{current_process_identity, ProcessIdentity};

pub const INTENT_WAL_SCHEMA: &str = "intent-wal/1.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WalState {
    Prepared,
    Committing,
    Committed,
    RolledBack,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsIntent {
    pub target_path: String,
    pub existed_before: bool,
    pub before_sha256: Option<String>,
    pub before_backup_path: Option<String>,
    pub after_sha256: String,
    pub staged_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteIntent {
    pub db_path: String,
    pub operation: String,
    pub affected_rel_paths: Vec<String>,
    pub requires_rebuild_on_recovery: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanceDbIntent {
    pub db_dir: String,
    pub pre_versions: BTreeMap<String, u64>,
    pub expected_revision: Option<u64>,
    pub reconcile_action: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalRecord {
    pub schema: String,
    pub txn_id: String,
    pub project_root: String,
    pub created_at: String,
    pub updated_at: String,
    pub owner: ProcessIdentity,
    pub state: WalState,
    pub fs_intents: Vec<FsIntent>,
    pub sqlite_intent: Option<SqliteIntent>,
    pub lancedb_intent: Option<LanceDbIntent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalEnvelope {
    pub record: WalRecord,
    pub record_sha256: String,
}

/// Abstract SQLite backend hook for Intent WAL deterministic recovery.
pub trait SqliteWalBackend: Send + Sync {
    fn reconcile_sqlite(
        &self,
        project_root: &Path,
        intent: &SqliteIntent,
        committed_forward: bool,
    ) -> Result<(), String>;
}

/// Abstract LanceDB backend hook for Intent WAL version capture and rollback/reconcile.
pub trait LanceDbWalBackend: Send + Sync {
    fn snapshot_table_versions(&self, project_root: &Path)
        -> Result<BTreeMap<String, u64>, String>;

    fn rollback_table_versions(
        &self,
        project_root: &Path,
        pre_versions: &BTreeMap<String, u64>,
    ) -> Result<(), String>;

    fn reconcile_after_commit(
        &self,
        project_root: &Path,
        intent: &LanceDbIntent,
    ) -> Result<(), String>;
}

/// No-op SQLite backend for pure FS WAL operations and unit tests.
#[derive(Debug, Default)]
pub struct NoopSqliteWalBackend;

impl SqliteWalBackend for NoopSqliteWalBackend {
    fn reconcile_sqlite(
        &self,
        _project_root: &Path,
        _intent: &SqliteIntent,
        _committed_forward: bool,
    ) -> Result<(), String> {
        Ok(())
    }
}

/// No-op LanceDB backend for pure FS WAL operations and unit tests.
#[derive(Debug, Default)]
pub struct NoopLanceDbWalBackend;

impl LanceDbWalBackend for NoopLanceDbWalBackend {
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
        Ok(())
    }

    fn reconcile_after_commit(
        &self,
        _project_root: &Path,
        _intent: &LanceDbIntent,
    ) -> Result<(), String> {
        Ok(())
    }
}

/// Production SQLite FTS5 WAL backend preserving `wiki_fts.rs` (`rusqlite` WAL + 5s `busy_timeout`).
#[derive(Debug, Default)]
pub struct WikiFtsWalBackend;

impl SqliteWalBackend for WikiFtsWalBackend {
    fn reconcile_sqlite(
        &self,
        project_root: &Path,
        intent: &SqliteIntent,
        _committed_forward: bool,
    ) -> Result<(), String> {
        let proj_str = project_root.to_string_lossy().to_string();
        if intent.requires_rebuild_on_recovery || intent.operation == "rebuild" {
            let _ = crate::commands::wiki_fts::wiki_fts_rebuild_for_wal(&proj_str)?;
            return Ok(());
        }
        for rel in &intent.affected_rel_paths {
            let candidate = project_root.join("QM").join(rel);
            let legacy = project_root.join("wiki").join(rel);
            if candidate.is_file() || legacy.is_file() {
                let _ = crate::commands::wiki_fts::wiki_fts_upsert_for_wal(&proj_str, rel)?;
            } else {
                let _ = crate::commands::wiki_fts::wiki_fts_delete_for_wal(&proj_str, rel)?;
            }
        }
        Ok(())
    }
}

/// Production LanceDB WAL backend using Lance table versioning (`checkout` + `restore`).
#[derive(Debug, Default)]
pub struct CanonLanceDbWalBackend;

impl LanceDbWalBackend for CanonLanceDbWalBackend {
    fn snapshot_table_versions(
        &self,
        project_root: &Path,
    ) -> Result<BTreeMap<String, u64>, String> {
        let db_dir = crate::canon::store::shared_lancedb_dir(project_root);
        if !db_dir.is_dir() {
            return Ok(BTreeMap::new());
        }
        run_async_wal_op(async move {
            let db = lancedb::connect(db_dir.to_string_lossy().as_ref())
                .execute()
                .await
                .map_err(|e| format!("WAL_LANCEDB_CONNECT_ERROR: {e}"))?;
            let tables = db
                .table_names()
                .execute()
                .await
                .map_err(|e| format!("WAL_LANCEDB_LIST_ERROR: {e}"))?;
            let mut versions = BTreeMap::new();
            for name in tables {
                if let Ok(tbl) = db.open_table(&name).execute().await {
                    if let Ok(ver) = tbl.version().await {
                        versions.insert(name, ver);
                    }
                }
            }
            Ok(versions)
        })
    }

    fn rollback_table_versions(
        &self,
        project_root: &Path,
        pre_versions: &BTreeMap<String, u64>,
    ) -> Result<(), String> {
        let proj_str = project_root.to_string_lossy().to_string();
        if pre_versions.is_empty() {
            return Ok(());
        }
        let db_dir = crate::canon::store::shared_lancedb_dir(project_root);
        if !db_dir.is_dir() {
            return Ok(());
        }
        let versions_owned = pre_versions.clone();
        let proj_for_invalidate = proj_str.clone();
        let res = run_async_wal_op(async move {
            let db = lancedb::connect(db_dir.to_string_lossy().as_ref())
                .execute()
                .await
                .map_err(|e| format!("WAL_LANCEDB_CONNECT_ERROR: {e}"))?;
            let existing = db
                .table_names()
                .execute()
                .await
                .map_err(|e| format!("WAL_LANCEDB_LIST_ERROR: {e}"))?;
            for (table_name, target_ver) in versions_owned {
                if !existing.iter().any(|t| t == &table_name) {
                    continue;
                }
                let tbl = db
                    .open_table(&table_name)
                    .execute()
                    .await
                    .map_err(|e| format!("WAL_LANCEDB_OPEN_ERROR ({table_name}): {e}"))?;
                let cur_ver = tbl.version().await.unwrap_or(target_ver);
                if cur_ver != target_ver {
                    tbl.checkout(target_ver)
                        .await
                        .map_err(|e| format!("WAL_LANCEDB_CHECKOUT_ERROR ({table_name}): {e}"))?;
                    tbl.restore()
                        .await
                        .map_err(|e| format!("WAL_LANCEDB_RESTORE_ERROR ({table_name}): {e}"))?;
                }
            }
            // invalidate_db_conn also invalidates the canon store cache.
            crate::commands::vectorstore_ann::invalidate_db_conn(&proj_for_invalidate).await;
            Ok(())
        });
        crate::canon::store::invalidate_canon_store_cache(&proj_str);
        res
    }

    fn reconcile_after_commit(
        &self,
        project_root: &Path,
        _intent: &LanceDbIntent,
    ) -> Result<(), String> {
        let proj_str = project_root.to_string_lossy().to_string();
        run_async_wal_op(async move {
            // invalidate_db_conn also invalidates the canon store cache.
            crate::commands::vectorstore_ann::invalidate_db_conn(&proj_str).await;
            Ok(())
        })
    }
}

fn run_async_wal_op<F, T>(fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
    T: Send + 'static,
{
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| format!("WAL_RUNTIME_ERROR: {e}"))?;
            rt.block_on(fut)
        })
        .join()
        .map_err(|_| "WAL_RUNTIME_PANIC: LanceDB WAL thread panicked".to_string())?
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("WAL_RUNTIME_ERROR: {e}"))?;
        rt.block_on(fut)
    }
}

/// Input specification for a single file write registered into an Intent WAL transaction.
#[derive(Debug, Clone)]
pub struct FsWriteSpec {
    pub target_path: PathBuf,
    pub before_bytes: Option<Vec<u8>>,
    pub after_bytes: Vec<u8>,
}

/// Live transaction handle tracked by `IntentWalManager`.
#[derive(Debug, Clone)]
pub struct ActiveWalTxn {
    pub wal_file: PathBuf,
    pub staging_dir: PathBuf,
    pub record: WalRecord,
}

/// Cross-storage Intent WAL manager scoped to a project root and its WAL directory.
#[derive(Debug, Clone)]
pub struct IntentWalManager {
    project_root: PathBuf,
    wal_dir: PathBuf,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn compute_record_sha256(record: &WalRecord) -> Result<String, String> {
    let serialized = serde_json::to_vec(record).map_err(|e| format!("WAL_SERIALIZE_ERROR: {e}"))?;
    Ok(sha256_hex(&serialized))
}

pub(crate) fn write_bytes_fsync_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("WAL_MKDIR_ERROR '{}': {e}", parent.display()))?;
    }
    let tmp = dest.with_file_name(format!(
        ".wal-tmp-{}-{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let mut f =
        File::create(&tmp).map_err(|e| format!("WAL_CREATE_ERROR '{}': {e}", tmp.display()))?;
    if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&tmp);
        return Err(format!("WAL_WRITE_ERROR '{}': {e}", tmp.display()));
    }
    drop(f);

    rename_with_windows_retry(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!(
            "WAL_RENAME_ERROR '{}' -> '{}': {e}",
            tmp.display(),
            dest.display()
        )
    })
}

pub(crate) fn rename_with_windows_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        const RETRY_MS: [u64; 4] = [15, 35, 75, 150];
        let mut attempt = 0;
        loop {
            match fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(e)
                    if attempt < RETRY_MS.len()
                        && matches!(e.raw_os_error(), Some(5 | 32 | 33)) =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(RETRY_MS[attempt]));
                    attempt += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
}

fn persist_envelope(wal_file: &Path, record: &WalRecord) -> Result<(), String> {
    let record_sha256 = compute_record_sha256(record)?;
    let envelope = WalEnvelope {
        record: record.clone(),
        record_sha256,
    };
    let bytes = serde_json::to_vec_pretty(&envelope)
        .map_err(|e| format!("WAL_ENVELOPE_SERIALIZE_ERROR: {e}"))?;
    write_bytes_fsync_atomic(wal_file, &bytes)
}

impl IntentWalManager {
    pub fn for_project(project_root: &Path) -> Self {
        let wal_dir = local_index_store::resolve_wal_dir(project_root);
        Self {
            project_root: project_root.to_path_buf(),
            wal_dir,
        }
    }

    pub fn with_wal_dir(project_root: &Path, wal_dir: PathBuf) -> Self {
        Self {
            project_root: project_root.to_path_buf(),
            wal_dir,
        }
    }

    pub fn project_root(&self) -> &Path {
        &self.project_root
    }

    pub fn wal_dir(&self) -> &Path {
        &self.wal_dir
    }

    /// Stage pre-commit backups + intended payloads, then atomically persist a `Prepared` WAL.
    pub fn begin_transaction(
        &self,
        fs_specs: &[FsWriteSpec],
        sqlite_intent: Option<SqliteIntent>,
        lancedb_intent: Option<LanceDbIntent>,
    ) -> Result<ActiveWalTxn, String> {
        self.begin_transaction_with_owner(
            fs_specs,
            sqlite_intent,
            lancedb_intent,
            current_process_identity(),
        )
    }

    /// Variant allowing explicit owner identity (used by fault-injection tests to simulate
    /// crashed/rebooted/PID-reused owners).
    pub fn begin_transaction_with_owner(
        &self,
        fs_specs: &[FsWriteSpec],
        sqlite_intent: Option<SqliteIntent>,
        lancedb_intent: Option<LanceDbIntent>,
        owner: ProcessIdentity,
    ) -> Result<ActiveWalTxn, String> {
        fs::create_dir_all(&self.wal_dir)
            .map_err(|e| format!("WAL_DIR_ERROR '{}': {e}", self.wal_dir.display()))?;

        let txn_id = format!("txn-{}", uuid::Uuid::new_v4().simple());
        let staging_dir = self.wal_dir.join("staging").join(&txn_id);
        let before_dir = staging_dir.join("before");
        let after_dir = staging_dir.join("after");
        fs::create_dir_all(&before_dir).map_err(|e| format!("WAL_STAGE_BEFORE_ERROR: {e}"))?;
        fs::create_dir_all(&after_dir).map_err(|e| format!("WAL_STAGE_AFTER_ERROR: {e}"))?;

        let mut fs_intents = Vec::with_capacity(fs_specs.len());
        for (idx, spec) in fs_specs.iter().enumerate() {
            let (existed_before, before_sha256, before_backup_path) = match &spec.before_bytes {
                Some(bytes) => {
                    let backup_path = before_dir.join(format!("{idx:04}.bak"));
                    write_bytes_fsync_atomic(&backup_path, bytes)?;
                    (
                        true,
                        Some(sha256_hex(bytes)),
                        Some(backup_path.to_string_lossy().to_string()),
                    )
                }
                None => (false, None, None),
            };
            let staged_path = after_dir.join(format!("{idx:04}.staged"));
            write_bytes_fsync_atomic(&staged_path, &spec.after_bytes)?;
            fs_intents.push(FsIntent {
                target_path: spec.target_path.to_string_lossy().to_string(),
                existed_before,
                before_sha256,
                before_backup_path,
                after_sha256: sha256_hex(&spec.after_bytes),
                staged_path: Some(staged_path.to_string_lossy().to_string()),
            });
        }

        let now = Utc::now().to_rfc3339();
        let record = WalRecord {
            schema: INTENT_WAL_SCHEMA.to_string(),
            txn_id: txn_id.clone(),
            project_root: self.project_root.to_string_lossy().to_string(),
            created_at: now.clone(),
            updated_at: now,
            owner,
            state: WalState::Prepared,
            fs_intents,
            sqlite_intent,
            lancedb_intent,
        };

        let wal_file = self.wal_dir.join(format!("{txn_id}.wal.json"));
        if let Err(err) = persist_envelope(&wal_file, &record) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }

        Ok(ActiveWalTxn {
            wal_file,
            staging_dir,
            record,
        })
    }

    /// Transition an active WAL transaction from `Prepared` to `Committing` on disk.
    pub fn mark_committing(&self, txn: &mut ActiveWalTxn) -> Result<(), String> {
        txn.record.state = WalState::Committing;
        txn.record.updated_at = Utc::now().to_rfc3339();
        persist_envelope(&txn.wal_file, &txn.record)
    }

    /// Finalize a committed transaction and remove WAL + staging artifacts cleanly.
    pub fn mark_committed(&self, mut txn: ActiveWalTxn) -> Result<(), String> {
        txn.record.state = WalState::Committed;
        txn.record.updated_at = Utc::now().to_rfc3339();
        persist_envelope(&txn.wal_file, &txn.record)?;
        cleanup_txn_artifacts(&txn.wal_file, &txn.staging_dir);
        Ok(())
    }

    /// Cleanly mark an active transaction as rolled back and remove WAL + staging artifacts.
    pub fn mark_rolled_back(&self, mut txn: ActiveWalTxn) -> Result<(), String> {
        txn.record.state = WalState::RolledBack;
        txn.record.updated_at = Utc::now().to_rfc3339();
        let _ = persist_envelope(&txn.wal_file, &txn.record);
        cleanup_txn_artifacts(&txn.wal_file, &txn.staging_dir);
        Ok(())
    }
}

pub(crate) fn cleanup_txn_artifacts(wal_file: &Path, staging_dir: &Path) {
    if let Err(e) = fs::remove_dir_all(staging_dir) {
        if e.kind() != ErrorKind::NotFound {
            log::warn!(
                "Failed to remove WAL staging dir '{}': {e}",
                staging_dir.display()
            );
        }
    }
    if let Err(e) = fs::remove_file(wal_file) {
        if e.kind() != ErrorKind::NotFound {
            log::warn!("Failed to remove WAL file '{}': {e}", wal_file.display());
        }
    }
}

/// Infer a common project root directory for a batch of target paths.
pub fn infer_wal_scope_root(targets: &[PathBuf]) -> PathBuf {
    for target in targets {
        let mut cur = target.parent();
        while let Some(dir) = cur {
            if dir.join(".niko-buddy").is_dir()
                || dir.join("QM").is_dir()
                || dir.join(".novel").is_dir()
            {
                return dir.to_path_buf();
            }
            cur = dir.parent();
        }
    }
    targets
        .first()
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn wal_lifecycle_noop_backends_envelope_digest_and_scope_inference() {
        let tmp = TempDir::new().unwrap();
        let proj = tmp.path().join("wal-unit-proj");
        fs::create_dir_all(proj.join(".novel")).unwrap();
        let wal_dir = tmp.path().join("custom-wal");

        let mgr = IntentWalManager::with_wal_dir(&proj, wal_dir.clone());
        assert_eq!(mgr.project_root(), proj.as_path());
        assert_eq!(mgr.wal_dir(), wal_dir.as_path());

        let target = proj.join("QM/ch01.md");
        let spec = FsWriteSpec {
            target_path: target.clone(),
            before_bytes: Some(b"old".to_vec()),
            after_bytes: b"new".to_vec(),
        };
        let mut txn = mgr
            .begin_transaction(
                std::slice::from_ref(&spec),
                Some(SqliteIntent {
                    db_path: "wiki-fts.sqlite".into(),
                    operation: "reindex".into(),
                    affected_rel_paths: vec!["QM/ch01.md".into()],
                    requires_rebuild_on_recovery: true,
                }),
                Some(LanceDbIntent {
                    db_dir: "lancedb".into(),
                    pre_versions: BTreeMap::from([("canon_entities".into(), 1)]),
                    expected_revision: Some(2),
                    reconcile_action: "invalidate".into(),
                }),
            )
            .unwrap();
        assert_eq!(txn.record.state, WalState::Prepared);
        assert!(txn.wal_file.is_file());
        let digest = compute_record_sha256(&txn.record).unwrap();
        assert_eq!(digest.len(), 64);

        mgr.mark_committing(&mut txn).unwrap();
        assert_eq!(txn.record.state, WalState::Committing);
        let wal_file = txn.wal_file.clone();
        let staging_dir = txn.staging_dir.clone();
        mgr.mark_committed(txn).unwrap();
        assert!(!wal_file.exists());
        assert!(!staging_dir.exists());

        // Rolled-back transaction cleans artifacts
        let txn_rb = mgr.begin_transaction(&[spec], None, None).unwrap();
        let rb_wal = txn_rb.wal_file.clone();
        let rb_stage = txn_rb.staging_dir.clone();
        mgr.mark_rolled_back(txn_rb).unwrap();
        assert!(!rb_wal.exists());
        assert!(!rb_stage.exists());
        cleanup_txn_artifacts(&rb_wal, &rb_stage);

        // Noop backends & current_process_identity
        let id = current_process_identity();
        assert_eq!(id.pid, std::process::id());
        assert!(NoopSqliteWalBackend
            .reconcile_sqlite(
                &proj,
                &SqliteIntent {
                    db_path: "x".into(),
                    operation: "none".into(),
                    affected_rel_paths: vec![],
                    requires_rebuild_on_recovery: false,
                },
                true,
            )
            .is_ok());
        assert!(NoopLanceDbWalBackend
            .snapshot_table_versions(&proj)
            .unwrap()
            .is_empty());
        assert!(NoopLanceDbWalBackend
            .rollback_table_versions(&proj, &BTreeMap::new())
            .is_ok());
        assert!(NoopLanceDbWalBackend
            .reconcile_after_commit(
                &proj,
                &LanceDbIntent {
                    db_dir: "d".into(),
                    pre_versions: BTreeMap::new(),
                    expected_revision: None,
                    reconcile_action: "none".into(),
                },
            )
            .is_ok());

        assert_eq!(infer_wal_scope_root(&[target]), proj);
        assert_eq!(
            infer_wal_scope_root(&[PathBuf::from("orphan_dir/file.txt")]),
            PathBuf::from("orphan_dir")
        );
        assert_eq!(infer_wal_scope_root(&[]), PathBuf::from("."));
    }
}

#[cfg(test)]
#[path = "storage_wal_fault_tests.rs"]
mod fault_tests;
