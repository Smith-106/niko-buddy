// SPDX-License-Identifier: MIT
//! Cross-storage crash-recovery, backup tamper fail-closed, and FTS5 self-healing
//! fault-injection suite (`520` deterministic rounds, `RPO = 0`).
//! Backported one-way (MIT -> GPL-3.0-only) from niko-buddy-clean (Option C KPI-C2B-03).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::commands::backup::{
    do_export_backup, do_import_backup, BackupManifest, ExportParams, ImportParams, ImportStrategy,
    ProjectBackupInfo, ProjectRestoreInfo,
};
use crate::commands::backup_crypto;
use crate::commands::wiki_fts::{
    evict_wiki_fts_ro_pool_for_project, wiki_fts_rebuild, wiki_fts_search, wiki_fts_stats,
};
use crate::fs_scope;
use crate::local_index_store::{
    ensure_project_uuid, resolve_lancedb_dir, resolve_wal_dir, resolve_wiki_fts_db_path,
    set_local_index_root_override_for_project,
};
use crate::storage_wal::{
    FsWriteSpec, IntentWalManager, LanceDbIntent, LanceDbWalBackend, SqliteIntent,
    SqliteWalBackend, WikiFtsWalBackend,
};
use crate::storage_wal_process::{current_process_identity, ProcessIdentity};

/// Deterministic xorshift64* PRNG for reproducible 500+ round crash-injection runs.
struct DeterministicRng {
    state: u64,
}

impl DeterministicRng {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }
}

struct TrackingLanceDbBackend {
    rollbacks: AtomicUsize,
    reconciles: AtomicUsize,
    versions: Mutex<BTreeMap<String, u64>>,
}

impl TrackingLanceDbBackend {
    fn new() -> Self {
        let mut init = BTreeMap::new();
        init.insert("canon_entities".to_string(), 1);
        init.insert("canon_facts".to_string(), 1);
        Self {
            rollbacks: AtomicUsize::new(0),
            reconciles: AtomicUsize::new(0),
            versions: Mutex::new(init),
        }
    }

    fn snapshot(&self) -> BTreeMap<String, u64> {
        self.versions.lock().unwrap().clone()
    }

    fn advance(&self) {
        let mut map = self.versions.lock().unwrap();
        for v in map.values_mut() {
            *v += 1;
        }
    }
}

impl LanceDbWalBackend for TrackingLanceDbBackend {
    fn snapshot_table_versions(
        &self,
        _project_root: &Path,
    ) -> Result<BTreeMap<String, u64>, String> {
        Ok(self.snapshot())
    }

    fn rollback_table_versions(
        &self,
        _project_root: &Path,
        pre_versions: &BTreeMap<String, u64>,
    ) -> Result<(), String> {
        self.rollbacks.fetch_add(1, Ordering::SeqCst);
        let mut map = self.versions.lock().unwrap();
        for (tbl, ver) in pre_versions {
            map.insert(tbl.clone(), *ver);
        }
        Ok(())
    }

    fn reconcile_after_commit(
        &self,
        _project_root: &Path,
        _intent: &LanceDbIntent,
    ) -> Result<(), String> {
        self.reconciles.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

struct CountingSqliteBackend {
    reconciles: AtomicUsize,
}

impl CountingSqliteBackend {
    fn new() -> Self {
        Self {
            reconciles: AtomicUsize::new(0),
        }
    }
}

impl SqliteWalBackend for CountingSqliteBackend {
    fn reconcile_sqlite(
        &self,
        _project_root: &Path,
        _intent: &SqliteIntent,
        _committed_forward: bool,
    ) -> Result<(), String> {
        self.reconciles.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn assert_synced_dir_clean_of_derived_indexes(project_root: &Path) {
    fn walk(dir: &Path) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            assert!(
                !name.ends_with(".sqlite")
                    && !name.ends_with(".sqlite-wal")
                    && !name.ends_with(".sqlite-shm"),
                "derived binary index leaked into synced project dir: {}",
                path.display()
            );
            if path.is_dir() {
                assert!(
                    name != "lancedb" && name != "wal",
                    "derived index directory leaked into synced project dir: {}",
                    path.display()
                );
                walk(&path);
            }
        }
    }
    walk(project_root);
}

#[test]
fn crash_recovery_500_rounds_rpo_zero_cross_store() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let project_tmp = TempDir::new().unwrap();
    let local_idx_tmp = TempDir::new().unwrap();
    let _idx_override = set_local_index_root_override_for_project(
        project_tmp.path(),
        local_idx_tmp.path().to_path_buf(),
    );

    let project_root = project_tmp.path();
    fs::create_dir_all(project_root.join("QM/chapters")).unwrap();

    fs_scope::with_test_scope_override(false, None, || {
        let project_uuid = ensure_project_uuid(project_root).expect("ensure project uuid");
        assert!(!project_uuid.is_empty());

        let wal_dir = resolve_wal_dir(project_root);
        let (fts_db, fts_is_local) = resolve_wiki_fts_db_path(project_root, true).unwrap();
        assert!(fts_is_local);
        let lancedb_dir = resolve_lancedb_dir(project_root);
        assert!(wal_dir.starts_with(local_idx_tmp.path()));
        assert!(fts_db.starts_with(local_idx_tmp.path()));
        assert!(lancedb_dir.starts_with(local_idx_tmp.path()));

        let mut expected_files: BTreeMap<PathBuf, Option<Vec<u8>>> = BTreeMap::new();
        for i in 0..6 {
            let p = project_root.join(format!("QM/chapters/ch-{i:02}.md"));
            let body = format!("# Chapter {i}\n\nBaseline durable manuscript content v0 ({i}).\n")
                .into_bytes();
            fs::write(&p, &body).unwrap();
            expected_files.insert(p, Some(body));
        }
        let extra_new_path = project_root.join("QM/chapters/ch-ephemeral.md");
        expected_files.insert(extra_new_path.clone(), None);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let initial_fts = rt
            .block_on(wiki_fts_rebuild(project_root.to_string_lossy().to_string()))
            .expect("initial fts build");
        assert_eq!(initial_fts.indexed, 6);

        let wal = IntentWalManager::for_project(project_root);
        let lance_backend = Arc::new(TrackingLanceDbBackend::new());
        let sqlite_backend = CountingSqliteBackend::new();
        let mut rng = DeterministicRng::new(0x2026_1225_DEAD_BEEF);

        let live_identity = current_process_identity();
        const TOTAL_ROUNDS: usize = 520;
        let mut mode_counts = [0usize; 7];

        for round in 0..TOTAL_ROUNDS {
            let mode = rng.gen_range(7);
            mode_counts[mode] += 1;

            let batch_len = 2 + rng.gen_range(3);
            let mut chosen_paths: Vec<PathBuf> = Vec::with_capacity(batch_len);
            let mut attempts = 0usize;
            while chosen_paths.len() < batch_len && attempts < 24 {
                let slot = (round + attempts + rng.gen_range(6)) % 6;
                let p = project_root.join(format!("QM/chapters/ch-{slot:02}.md"));
                if !chosen_paths.contains(&p) {
                    chosen_paths.push(p);
                }
                attempts += 1;
            }
            if round % 5 == 0 && !chosen_paths.contains(&extra_new_path) {
                chosen_paths.push(extra_new_path.clone());
            }

            let before_snapshot = expected_files.clone();
            let mut after_snapshot = expected_files.clone();
            let mut specs: Vec<FsWriteSpec> = Vec::with_capacity(chosen_paths.len());
            let mut affected_rels: Vec<String> = Vec::with_capacity(chosen_paths.len());

            for p in &chosen_paths {
                let before_bytes = before_snapshot.get(p).cloned().flatten();
                let after_bytes = format!(
                    "# Chapter {}\n\nRound {round} durable commit token R{round}_MODE{mode}.\n",
                    p.file_stem().unwrap().to_string_lossy()
                )
                .into_bytes();
                after_snapshot.insert(p.clone(), Some(after_bytes.clone()));
                specs.push(FsWriteSpec {
                    target_path: p.clone(),
                    before_bytes,
                    after_bytes,
                });
                affected_rels.push(
                    p.strip_prefix(project_root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            }

            let pre_lance_versions = lance_backend.snapshot();
            let sqlite_intent = Some(SqliteIntent {
                db_path: fts_db.to_string_lossy().to_string(),
                operation: "upsert".to_string(),
                affected_rel_paths: affected_rels,
                requires_rebuild_on_recovery: false,
            });
            let lance_intent = Some(LanceDbIntent {
                db_dir: lancedb_dir.to_string_lossy().to_string(),
                pre_versions: pre_lance_versions.clone(),
                expected_revision: Some((round + 1) as u64),
                reconcile_action: "invalidate_or_rollback".to_string(),
            });

            match mode {
                0 => {
                    let rebooted_owner = ProcessIdentity {
                        boot_uuid: format!("boot-rebooted-{round}"),
                        pid: live_identity.pid,
                        process_start_time_ns: live_identity.process_start_time_ns,
                    };
                    let _txn = wal
                        .begin_transaction_with_owner(
                            &specs,
                            sqlite_intent,
                            lance_intent,
                            rebooted_owner,
                        )
                        .expect("begin prepared txn");
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.recovered_rolled_back, 1);
                }
                1 => {
                    let dead_owner = ProcessIdentity {
                        boot_uuid: live_identity.boot_uuid.clone(),
                        pid: 999_999,
                        process_start_time_ns: 12345,
                    };
                    let mut txn = wal
                        .begin_transaction_with_owner(
                            &specs,
                            sqlite_intent,
                            lance_intent,
                            dead_owner,
                        )
                        .expect("begin txn");
                    wal.mark_committing(&mut txn).expect("mark committing");
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.recovered_rolled_back, 1);
                }
                2 => {
                    let reused_pid_owner = ProcessIdentity {
                        boot_uuid: live_identity.boot_uuid.clone(),
                        pid: live_identity.pid,
                        process_start_time_ns: live_identity
                            .process_start_time_ns
                            .wrapping_add(99_999_999),
                    };
                    let mut txn = wal
                        .begin_transaction_with_owner(
                            &specs,
                            sqlite_intent,
                            lance_intent,
                            reused_pid_owner,
                        )
                        .expect("begin partial txn");
                    wal.mark_committing(&mut txn).expect("mark committing");
                    lance_backend.advance();
                    let partial_k = 1 + rng.gen_range(specs.len() - 1);
                    for spec in specs.iter().take(partial_k) {
                        fs::write(&spec.target_path, &spec.after_bytes).unwrap();
                    }
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.skipped_live_owner, 0);
                    assert_eq!(rep.recovered_rolled_back, 1);
                    assert_eq!(lance_backend.snapshot(), pre_lance_versions);
                }
                3 => {
                    let crashed_owner = ProcessIdentity {
                        boot_uuid: format!("boot-powerloss-{round}"),
                        pid: 4242,
                        process_start_time_ns: 777,
                    };
                    let mut txn = wal
                        .begin_transaction_with_owner(
                            &specs,
                            sqlite_intent,
                            lance_intent,
                            crashed_owner,
                        )
                        .expect("begin truncated txn");
                    wal.mark_committing(&mut txn).expect("mark committing");
                    fs::write(&specs[0].target_path, &specs[0].after_bytes).unwrap();
                    fs::write(&specs[1].target_path, b"HALF_WRITTEN_TRUNCATED_\x00\xFF").unwrap();
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.recovered_rolled_back, 1);
                }
                4 => {
                    let crashed_owner = ProcessIdentity {
                        boot_uuid: format!("boot-postfs-{round}"),
                        pid: 8888,
                        process_start_time_ns: 888,
                    };
                    let mut txn = wal
                        .begin_transaction_with_owner(
                            &specs,
                            sqlite_intent,
                            lance_intent,
                            crashed_owner,
                        )
                        .expect("begin post-fs txn");
                    wal.mark_committing(&mut txn).expect("mark committing");
                    for spec in &specs {
                        fs::write(&spec.target_path, &spec.after_bytes).unwrap();
                    }
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.recovered_forward, 1);
                    expected_files = after_snapshot;
                }
                5 => {
                    let corrupt_wal = wal_dir.join(format!("txn-corrupt-{round}.wal.json"));
                    fs::create_dir_all(&wal_dir).unwrap();
                    fs::write(&corrupt_wal, b"{\"record\":{\"txnId\":\"half-written").unwrap();
                    let rep = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert!(rep.errors.is_empty(), "round {round}: {:?}", rep.errors);
                    assert_eq!(rep.quarantined_corrupt, 1);
                    assert!(!corrupt_wal.exists());
                }
                _ => {
                    let mut txn = wal
                        .begin_transaction(&specs, sqlite_intent, lance_intent)
                        .expect("begin live txn");
                    let skipped = wal.recover_pending(&sqlite_backend, lance_backend.as_ref());
                    assert_eq!(skipped.skipped_live_owner, 1);
                    assert_eq!(skipped.recovered_rolled_back, 0);

                    wal.mark_committing(&mut txn).expect("mark committing");
                    for spec in &specs {
                        fs::write(&spec.target_path, &spec.after_bytes).unwrap();
                    }
                    wal.mark_committed(txn).expect("mark committed");
                    expected_files = after_snapshot;
                }
            }

            for (path, expected_opt) in &expected_files {
                match expected_opt {
                    Some(exp_bytes) => {
                        let actual = fs::read(path).unwrap_or_else(|e| {
                            panic!(
                                "round {round} (mode {mode}) missing expected file {}: {e}",
                                path.display()
                            )
                        });
                        assert_eq!(
                            &actual,
                            exp_bytes,
                            "round {round} (mode {mode}) RPO=0 violation on {}",
                            path.display()
                        );
                    }
                    None => {
                        assert!(
                            !path.exists(),
                            "round {round} (mode {mode}) half-baked new file leaked: {}",
                            path.display()
                        );
                    }
                }
            }

            if wal_dir.is_dir() {
                let active_wals: Vec<_> = fs::read_dir(&wal_dir)
                    .unwrap()
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().ends_with(".wal.json"))
                    .collect();
                assert!(active_wals.is_empty(), "round {round} left active WALs");
            }

            if round % 130 == 129 {
                let real_fts_backend = WikiFtsWalBackend;
                real_fts_backend
                    .reconcile_sqlite(
                        project_root,
                        &SqliteIntent {
                            db_path: fts_db.to_string_lossy().to_string(),
                            operation: "rebuild".to_string(),
                            affected_rel_paths: vec![],
                            requires_rebuild_on_recovery: true,
                        },
                        true,
                    )
                    .expect("real WikiFtsWalBackend rebuild");
                let expected_count = expected_files.values().filter(|v| v.is_some()).count();
                let stats = rt
                    .block_on(wiki_fts_stats(project_root.to_string_lossy().to_string()))
                    .expect("wiki_fts_stats");
                assert_eq!(stats.doc_count, expected_count);
            }
        }

        assert!(lance_backend.rollbacks.load(Ordering::SeqCst) > 0);
        assert!(lance_backend.reconciles.load(Ordering::SeqCst) > 0);
        assert!(sqlite_backend.reconciles.load(Ordering::SeqCst) > 0);
        assert_synced_dir_clean_of_derived_indexes(project_root);

        // Verify FTS5 self-heals on corrupt machine-local DB without leaking into synced dir
        let proj_str = project_root.to_string_lossy().to_string();
        evict_wiki_fts_ro_pool_for_project(&proj_str);
        fs::write(&fts_db, b"CORRUPTED_FTS5_HEADER_BYTES_FOR_TEST_0001").unwrap();
        let hits = rt
            .block_on(wiki_fts_search(proj_str, "Chapter".to_string(), Some(10)))
            .expect("fts search self-heals corrupt local db");
        assert!(!hits.is_empty());
        assert_synced_dir_clean_of_derived_indexes(project_root);
    });
}

#[test]
fn encrypted_backup_roundtrip_and_tamper_fail_closed_matrix() {
    struct CancelReset;
    impl Drop for CancelReset {
        fn drop(&mut self) {
            crate::commands::backup::reset_backup_cancel_for_test();
        }
    }
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _cancel_reset = CancelReset;
    crate::commands::backup::reset_backup_cancel_for_test();
    let tmp = TempDir::new().unwrap();

    fs_scope::with_test_scope_override(false, None, || {
        let src_state = tmp.path().join("src-app-state.json");
        fs::write(
            &src_state,
            r#"{"theme":"obsidian","apiKey":"sk-never-export"}"#,
        )
        .unwrap();
        let src_proj = tmp.path().join("src_novel");
        fs::create_dir_all(src_proj.join("QM")).unwrap();
        fs::write(src_proj.join("QM/ch01.md"), "第十章 十年零丢稿契约原文").unwrap();
        fs::write(src_proj.join("QM/ch02.md"), "第十一章 完整校验正文").unwrap();

        let plain_zip = tmp.path().join("clean.zip");
        let enc_zip = tmp.path().join("encrypted.nbak");

        do_export_backup(
            ExportParams {
                save_path: plain_zip.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({"sidebar": "pinned"}),
                projects: vec![ProjectBackupInfo {
                    id: "book1".to_string(),
                    name: "Book 1".to_string(),
                    path: src_proj.to_string_lossy().to_string(),
                }],
                passphrase: None,
            },
            &src_state,
            |_| {},
        )
        .expect("plain export");

        do_export_backup(
            ExportParams {
                save_path: enc_zip.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({"sidebar": "pinned"}),
                projects: vec![ProjectBackupInfo {
                    id: "book1".to_string(),
                    name: "Book 1".to_string(),
                    path: src_proj.to_string_lossy().to_string(),
                }],
                passphrase: Some("vault-grade-argon2id-passphrase".to_string()),
            },
            &src_state,
            |_| {},
        )
        .expect("encrypted export");

        let enc_raw = fs::read(&enc_zip).unwrap();
        assert!(enc_raw.starts_with(backup_crypto::BACKUP_ENC_MAGIC));

        let live_state_dir = tmp.path().join("live-state-dir");
        fs::create_dir_all(&live_state_dir).unwrap();
        let live_state_file = live_state_dir.join("app-state.json");
        let live_proj = tmp.path().join("live_novel");
        fs::create_dir_all(live_proj.join("QM")).unwrap();
        fs::write(&live_state_file, r#"{"sentinel":"LIVE_STATE_INTACT"}"#).unwrap();
        fs::write(live_proj.join("QM/ch01.md"), "LIVE_CHAPTER_UNTOUCHED").unwrap();

        let assert_live_untouched = || {
            assert_eq!(
                fs::read_to_string(&live_state_file).unwrap(),
                r#"{"sentinel":"LIVE_STATE_INTACT"}"#
            );
            assert_eq!(
                fs::read_to_string(live_proj.join("QM/ch01.md")).unwrap(),
                "LIVE_CHAPTER_UNTOUCHED"
            );
        };

        // Missing passphrase fails closed
        assert!(do_import_backup(
            ImportParams {
                zip_path: enc_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: live_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &live_state_dir,
            |_| {},
        )
        .unwrap_err()
        .contains("BACKUP_CRYPTO_PASSPHRASE_REQUIRED"));
        assert_live_untouched();

        // Wrong passphrase fails closed
        assert!(do_import_backup(
            ImportParams {
                zip_path: enc_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: live_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: Some("wrong-pw".to_string()),
            },
            &live_state_dir,
            |_| {},
        )
        .unwrap_err()
        .contains("BACKUP_CRYPTO_AUTH_FAILED"));
        assert_live_untouched();

        // Ciphertext flip fails closed
        let mut flipped_ct = enc_raw.clone();
        let last = flipped_ct.len() - 1;
        flipped_ct[last] ^= 0x80;
        let z_ct = tmp.path().join("attack_ct_flip.nbak");
        fs::write(&z_ct, &flipped_ct).unwrap();
        assert!(do_import_backup(
            ImportParams {
                zip_path: z_ct.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: live_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: Some("vault-grade-argon2id-passphrase".to_string()),
            },
            &live_state_dir,
            |_| {},
        )
        .unwrap_err()
        .contains("BACKUP_CRYPTO_AUTH_FAILED"));
        assert_live_untouched();

        // AAD header flip fails closed
        let mut flipped_aad = enc_raw;
        if flipped_aad.len() > 24 {
            flipped_aad[20] ^= 0x01;
        }
        let z_aad = tmp.path().join("attack_aad_flip.nbak");
        fs::write(&z_aad, &flipped_aad).unwrap();
        assert!(do_import_backup(
            ImportParams {
                zip_path: z_aad.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: live_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: Some("vault-grade-argon2id-passphrase".to_string()),
            },
            &live_state_dir,
            |_| {},
        )
        .is_err());
        assert_live_untouched();

        // Verify plaintext backup still carries credentials_included: false & entry_sha256
        let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
        {
            let mut ar = ZipArchive::new(File::open(&plain_zip).unwrap()).unwrap();
            for i in 0..ar.len() {
                let mut e = ar.by_index(i).unwrap();
                let mut buf = Vec::new();
                e.read_to_end(&mut buf).unwrap();
                entries.push((e.name().unwrap().to_string(), buf));
            }
        }
        let manifest_raw = entries
            .iter()
            .find(|(n, _)| n == "manifest.json")
            .unwrap()
            .1
            .clone();
        let manifest: BackupManifest = serde_json::from_slice(&manifest_raw).unwrap();
        assert!(!manifest.credentials_included);
        assert!(manifest
            .entry_sha256
            .contains_key("projects/book1/wiki/ch01.md"));

        // Tampered plain entry fails closed via entry_sha256
        let z_tamper = tmp.path().join("tampered.zip");
        {
            let f = File::create(&z_tamper).unwrap();
            let mut zw = ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            for (name, bytes) in &entries {
                zw.start_file(name, opts).unwrap();
                if name == "projects/book1/wiki/ch01.md" {
                    zw.write_all(b"TAMPERED_BYTE_PAYLOAD").unwrap();
                } else {
                    zw.write_all(bytes).unwrap();
                }
            }
            zw.finish().unwrap();
        }
        let tampered_res = do_import_backup(
            ImportParams {
                zip_path: z_tamper.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: live_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &live_state_dir,
            |_| {},
        )
        .expect("structured tamper failure");
        assert!(!tampered_res.success);
        assert_live_untouched();

        // Clean encrypted restore succeeds & strips secrets
        let restored_proj = tmp.path().join("restored_clean");
        let restored_state_dir = tmp.path().join("restored-state-dir");
        let ok_proj = do_import_backup(
            ImportParams {
                zip_path: enc_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "book1".to_string(),
                    target_path: restored_proj.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: Some("vault-grade-argon2id-passphrase".to_string()),
            },
            &restored_state_dir,
            |_| {},
        )
        .expect("clean encrypted selective restore");
        assert!(ok_proj.success, "err={:?}", ok_proj.error);
        let ok_global = do_import_backup(
            ImportParams {
                zip_path: enc_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: Some("vault-grade-argon2id-passphrase".to_string()),
            },
            &restored_state_dir,
            |_| {},
        )
        .expect("clean encrypted global restore");
        assert!(ok_global.success, "err={:?}", ok_global.error);
        let restored_ch = if restored_proj.join("QM/ch01.md").is_file() {
            restored_proj.join("QM/ch01.md")
        } else {
            restored_proj.join("wiki/ch01.md")
        };
        assert_eq!(
            fs::read_to_string(restored_ch).unwrap(),
            "第十章 十年零丢稿契约原文"
        );
        assert!(
            !fs::read_to_string(restored_state_dir.join("app-state.json"))
                .unwrap()
                .contains("sk-never-export")
        );
    });
}
