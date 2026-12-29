// SPDX-License-Identifier: GPL-3.0-only

//! SQLite FTS5 损坏检测与自愈隔离辅助模块。
//!
//! 当检测到 `wiki-fts.sqlite` 头部或 B-tree 损坏（`SQLITE_CORRUPT` / `SQLITE_NOTADB` /
//! `PRAGMA quick_check(1)` 失败）时，先驱逐全部只读连接句柄并将损坏主库及 `-wal`/`-shm`/`-journal`
//! 伴随文件重命名隔离为 `.corrupt-<epoch_ms>`，再打开全新干净数据库完成写入或重建。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};

use crate::agent_gate_policy::metadata_is_symlink_or_reparse_point;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::{bump_write_gen_and_evict, ensure_schema, init_write_connection, wiki_fts_lock_key};

/// #202.1: 自愈隔离与血缘抢救元数据（供写删路径透传给前端触发告警或血缘重同步）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SelfHealOutcome {
    pub healed: bool,
    pub quarantine_path: Option<PathBuf>,
    pub salvaged_kg_refs: usize,
    pub lineage_lost: bool,
}

type SalvagedKgRefRow = (
    String,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
    i64,
);

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";
pub(super) const SQLITE_CORRUPT_QUICK_CHECK_MARKER: &str = "SQLITE_CORRUPT_QUICK_CHECK:";

pub(super) fn has_corrupt_sqlite_header(db_path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(db_path) else {
        return false;
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() || meta.len() == 0
    {
        return false;
    }
    let Ok(mut file) = fs::File::open(db_path) else {
        return false;
    };
    let mut header = [0u8; 16];
    match file.read_exact(&mut header) {
        Ok(()) => &header != SQLITE_HEADER_MAGIC,
        Err(_) => true,
    }
}

pub(super) fn is_sqlite_corruption_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("database is locked")
        || lower.contains("sqlite_busy")
        || lower.contains("database table is locked")
        || lower.contains("database schema is locked")
    {
        return false;
    }
    lower.contains("sqlite_corrupt_quick_check")
        || lower.contains("database disk image is malformed")
        || lower.contains("file is not a database")
        || lower.contains("malformed database schema")
        || lower.contains("malformed inverted index")
        || lower.contains("database corruption")
        || lower.contains("sqlite_corrupt")
        || lower.contains("sqlite_notadb")
        || lower.contains("malformed")
}

fn evaluate_quick_check_rows(
    rows: &mut dyn Iterator<Item = Result<String, String>>,
) -> Result<(), String> {
    let mut issues = Vec::new();
    let mut row_count = 0usize;
    for item in rows {
        let val = item?;
        row_count += 1;
        if !val.eq_ignore_ascii_case("ok") {
            issues.push(val);
        }
    }
    if row_count == 0 {
        return Err(format!(
            "{SQLITE_CORRUPT_QUICK_CHECK_MARKER} PRAGMA quick_check returned no rows"
        ));
    }
    if !issues.is_empty() {
        return Err(format!(
            "{SQLITE_CORRUPT_QUICK_CHECK_MARKER} {}",
            issues.join("; ")
        ));
    }
    Ok(())
}

pub(super) fn verify_sqlite_quick_check(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA quick_check(1)")
        .ctx("SQLite 完整性校验准备失败")?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .ctx("SQLite 完整性校验执行失败")?;
    let mut mapped = rows.map(|item| item.ctx("SQLite 完整性校验读取结果失败"));
    evaluate_quick_check_rows(&mut mapped)
}

fn current_epoch_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub(super) fn quarantine_corrupt_wiki_fts_files(db_path: &Path) -> Result<Option<PathBuf>, String> {
    quarantine_corrupt_wiki_fts_files_dyn(db_path, current_epoch_ms(), &mut |src, dst| {
        fs::rename(src, dst)
    })
}

fn is_windows_sharing_retryable(err: &std::io::Error) -> bool {
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

fn rename_with_windows_retry(
    lock_key: &str,
    src: &Path,
    dst: &Path,
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    const MAX_ATTEMPTS: u32 = 6;
    let mut attempt = 0u32;
    loop {
        match rename_fn(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) if is_windows_sharing_retryable(&err) && attempt + 1 < MAX_ATTEMPTS => {
                attempt += 1;
                bump_write_gen_and_evict(lock_key);
                std::thread::sleep(std::time::Duration::from_millis(10u64 << attempt.min(5)));
            }
            Err(err) => return Err(err),
        }
    }
}

fn rollback_quarantine(
    renamed_sidecars: &[(PathBuf, PathBuf)],
    candidate: &Path,
    db_path: &Path,
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) {
    for (orig, dst) in renamed_sidecars.iter().rev() {
        if let Err(rb_err) = rename_fn(dst, orig) {
            log::error!(
                "[wiki-fts] rollback failed for sidecar {} -> {}: {rb_err}",
                dst.display(),
                orig.display()
            );
        }
    }
    if let Err(rb_err) = rename_fn(candidate, db_path) {
        log::error!(
            "[wiki-fts] rollback failed for primary db {} -> {}: {rb_err}",
            candidate.display(),
            db_path.display()
        );
    }
}

#[cfg(test)]
pub(super) fn quarantine_corrupt_wiki_fts_files_with<F>(
    db_path: &Path,
    mut rename_fn: F,
) -> Result<Option<PathBuf>, String>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    quarantine_corrupt_wiki_fts_files_dyn(db_path, current_epoch_ms(), &mut rename_fn)
}

#[cfg(test)]
pub(super) fn quarantine_corrupt_wiki_fts_files_at_epoch<F>(
    db_path: &Path,
    epoch_ms: u128,
    mut rename_fn: F,
) -> Result<Option<PathBuf>, String>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    quarantine_corrupt_wiki_fts_files_dyn(db_path, epoch_ms, &mut rename_fn)
}

fn quarantine_corrupt_wiki_fts_files_dyn(
    db_path: &Path,
    epoch_ms: u128,
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<Option<PathBuf>, String> {
    let lock_key = wiki_fts_lock_key(db_path);
    bump_write_gen_and_evict(&lock_key);

    let meta = match fs::symlink_metadata(db_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).ctx_path("检查损坏 wiki-fts 数据库元数据失败", db_path),
    };

    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "拒绝隔离符号链接或重解析点 wiki-fts 文件: {}",
            db_path.display()
        ));
    }
    if !meta.file_type().is_file() {
        return Err(format!(
            "拒绝隔离非普通文件 wiki-fts 路径: {}",
            db_path.display()
        ));
    }

    let parent = db_path.parent().unwrap_or(Path::new(""));
    let file_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_fmt(format_args!(
            "wiki-fts 数据库文件名无效: {}",
            db_path.display()
        ))?;

    let mut suffix = format!("corrupt-{epoch_ms}");
    let mut candidate = parent.join(format!("{file_name}.{suffix}"));
    let mut seq = 1u32;
    while fs::symlink_metadata(&candidate).is_ok() {
        suffix = format!("corrupt-{epoch_ms}-{seq}");
        candidate = parent.join(format!("{file_name}.{suffix}"));
        seq = seq.checked_add(1).ok_or_msg("隔离文件名序号溢出")?;
    }

    rename_with_windows_retry(&lock_key, db_path, &candidate, rename_fn)
        .ctx_path("隔离损坏 wiki-fts 数据库失败", db_path)?;

    let mut renamed_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();

    for sidecar_ext in ["-wal", "-shm", "-journal"] {
        let sidecar_src = parent.join(format!("{file_name}{sidecar_ext}"));
        match fs::symlink_metadata(&sidecar_src) {
            Ok(sidecar_meta) => {
                if metadata_is_symlink_or_reparse_point(&sidecar_meta)
                    || !sidecar_meta.file_type().is_file()
                {
                    rollback_quarantine(&renamed_sidecars, &candidate, db_path, rename_fn);
                    return Err(format!(
                        "拒绝隔离非普通文件或符号链接 wiki-fts 伴随文件（已回滚主库）: {}",
                        sidecar_src.display()
                    ));
                }
                let sidecar_dst = parent.join(format!("{file_name}{sidecar_ext}.{suffix}"));
                if let Err(err) =
                    rename_with_windows_retry(&lock_key, &sidecar_src, &sidecar_dst, rename_fn)
                {
                    rollback_quarantine(&renamed_sidecars, &candidate, db_path, rename_fn);
                    return Err(format!(
                        "隔离 wiki-fts 伴随文件失败（已回滚主库，拒绝遗留陈旧 WAL/SHM/JOURNAL） {} -> {}: {err}",
                        sidecar_src.display(),
                        sidecar_dst.display()
                    ));
                }
                renamed_sidecars.push((sidecar_src, sidecar_dst));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                rollback_quarantine(&renamed_sidecars, &candidate, db_path, rename_fn);
                return Err(format!(
                    "检查 wiki-fts 伴随文件元数据失败（已回滚主库） {}: {err}",
                    sidecar_src.display()
                ));
            }
        }
    }

    log::warn!(
        "[wiki-fts] quarantined corrupt SQLite database to {}",
        candidate
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("<unknown>")
    );
    Ok(Some(candidate))
}

fn try_open_and_verify_write_connection(db_path: &Path) -> Result<Connection, String> {
    let conn = init_write_connection(db_path)?;
    if let Err(err) = verify_sqlite_quick_check(&conn) {
        drop(conn);
        return Err(err);
    }
    Ok(conn)
}

fn build_immutable_sqlite_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 32);
    encoded.push_str("file:");
    if !raw.starts_with('/') {
        encoded.push('/');
    }
    for b in raw.as_bytes() {
        match *b {
            b'?' => encoded.push_str("%3F"),
            b'#' => encoded.push_str("%23"),
            b'%' => encoded.push_str("%25"),
            b' ' => encoded.push_str("%20"),
            _ => encoded.push(*b as char),
        }
    }
    encoded.push_str("?immutable=1");
    encoded
}

fn salvage_chunk_kg_refs_from_quarantine(
    quarantine_path: &Path,
) -> Result<(Vec<SalvagedKgRefRow>, bool), String> {
    if has_corrupt_sqlite_header(quarantine_path) {
        return Err(format!(
            "隔离文件 SQLite 文件头已损坏，无法读取血缘: {}",
            quarantine_path.display()
        ));
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | OpenFlags::SQLITE_OPEN_URI;
    let uri = build_immutable_sqlite_uri(quarantine_path);
    let conn = Connection::open_with_flags(&uri, flags)
        .ctx_path("只读打开隔离 wiki-fts 库抢救血缘失败", quarantine_path)?;
    let _ = conn.execute_batch(
        "PRAGMA busy_timeout = 1000;
         PRAGMA query_only = ON;
         PRAGMA trusted_schema = OFF;
         PRAGMA mmap_size = 0;",
    );
    let table_exists = conn
        .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='chunk_kg_refs'")
        .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, i64>(0)))
        .map(|cnt| cnt > 0)
        .unwrap_or(false);
    if !table_exists {
        return Ok((Vec::new(), false));
    }

    let collect_query = |sql: &str| -> (Vec<SalvagedKgRefRow>, bool) {
        let mut out = Vec::new();
        let mut had_error = false;
        let Ok(mut stmt) = conn.prepare(sql) else {
            return (out, true);
        };
        let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
            ))
        }) else {
            return (out, true);
        };
        for item in rows {
            match item {
                Ok(row) => out.push(row),
                Err(_) => {
                    had_error = true;
                    break;
                }
            }
        }
        (out, had_error)
    };

    let (mut rows, mut partial_loss) = collect_query(
        "SELECT chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at
         FROM chunk_kg_refs
         ORDER BY CASE
            WHEN doc_rel_path LIKE 'manual/%' OR doc_rel_path LIKE 'manual:%' OR chunk_id LIKE 'manual:%' THEN 0
            ELSE 1
         END",
    );
    if partial_loss {
        // 全表扫描中途遇损坏页时，再单独抢救不可仅由 Markdown 重建的 manual/ 与 manual: 手工边。
        let (manual_rows, _) = collect_query(
            "SELECT chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at
             FROM chunk_kg_refs
             WHERE doc_rel_path LIKE 'manual/%' OR doc_rel_path LIKE 'manual:%' OR chunk_id LIKE 'manual:%'",
        );
        for mrow in manual_rows {
            if !rows.contains(&mrow) {
                rows.push(mrow);
            }
        }
        partial_loss = true;
    }
    Ok((rows, partial_loss))
}

fn restore_salvaged_chunk_kg_refs(
    conn: &mut Connection,
    rows: &[SalvagedKgRefRow],
) -> Result<usize, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .ctx("开启抢救 chunk_kg_refs 回写事务失败")?;
    ensure_schema(&tx)?;
    let mut restored = 0usize;
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO chunk_kg_refs(chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .ctx("准备抢救 chunk_kg_refs 插入语句失败")?;
        for (chunk_id, doc_rel_path, chapter_num, entity_id, edge_id, updated_at) in rows {
            stmt.execute(params![
                chunk_id,
                doc_rel_path,
                chapter_num,
                entity_id,
                edge_id,
                updated_at
            ])
            .ctx("回写抢救的 chunk_kg_refs 行失败")?;
            restored += 1;
        }
    }
    tx.commit().ctx("提交抢救 chunk_kg_refs 事务失败")?;
    Ok(restored)
}

fn quarantine_and_reopen_clean(db_path: &Path) -> Result<(Connection, SelfHealOutcome), String> {
    let quarantine_path = quarantine_corrupt_wiki_fts_files(db_path)?;
    let mut fresh = init_write_connection(db_path)?;
    verify_sqlite_quick_check(&fresh)?;

    let mut salvaged_kg_refs = 0usize;
    let mut lineage_lost = false;
    if let Some(ref qpath) = quarantine_path {
        match salvage_chunk_kg_refs_from_quarantine(qpath) {
            Ok((rows, partial_loss)) => {
                if !rows.is_empty() {
                    match restore_salvaged_chunk_kg_refs(&mut fresh, &rows) {
                        Ok(count) => {
                            salvaged_kg_refs = count;
                            lineage_lost = partial_loss;
                            log::warn!(
                                "[wiki-fts] salvaged {count} chunk_kg_refs row(s) from quarantined DB {} (partial_loss={partial_loss})",
                                qpath.display()
                            );
                        }
                        Err(err) => {
                            lineage_lost = true;
                            log::warn!(
                                "[wiki-fts] failed to restore salvaged chunk_kg_refs into clean DB: {err}"
                            );
                        }
                    }
                } else {
                    lineage_lost = partial_loss;
                }
            }
            Err(err) => {
                lineage_lost = true;
                log::warn!(
                    "[wiki-fts] could not salvage chunk_kg_refs from quarantined corrupt DB {}: {err}",
                    qpath.display()
                );
            }
        }
    }

    Ok((
        fresh,
        SelfHealOutcome {
            healed: true,
            quarantine_path,
            salvaged_kg_refs,
            lineage_lost,
        },
    ))
}

pub(super) fn open_write_connection_with_self_heal_detailed(
    db_path: &Path,
) -> Result<(Connection, SelfHealOutcome), String> {
    if has_corrupt_sqlite_header(db_path) {
        log::warn!(
            "[wiki-fts] detected corrupt SQLite header before open; quarantining DB and sidecars"
        );
        return quarantine_and_reopen_clean(db_path);
    }

    match try_open_and_verify_write_connection(db_path) {
        Ok(conn) => Ok((conn, SelfHealOutcome::default())),
        Err(err) if is_sqlite_corruption_error(&err) => {
            log::warn!(
                "[wiki-fts] detected SQLite corruption on open/quick_check ({err}); quarantining and recreating clean DB"
            );
            quarantine_and_reopen_clean(db_path)
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
pub(super) fn open_write_connection_with_self_heal(
    db_path: &Path,
) -> Result<(Connection, bool), String> {
    let (conn, outcome) = open_write_connection_with_self_heal_detailed(db_path)?;
    Ok((conn, outcome.healed))
}

fn run_with_self_heal_dyn(
    db_path: &Path,
    op_name: &str,
    op: &mut dyn FnMut(&mut Connection) -> Result<(), String>,
) -> Result<SelfHealOutcome, String> {
    let (mut conn, opened_outcome) = open_write_connection_with_self_heal_detailed(db_path)?;
    match op(&mut conn) {
        Ok(()) => Ok(opened_outcome),
        Err(err) if is_sqlite_corruption_error(&err) => {
            drop(conn);
            log::warn!(
                "[wiki-fts] {op_name} failed with SQLite corruption ({err}); quarantining and retrying once"
            );
            let (mut fresh, retry_outcome) = quarantine_and_reopen_clean(db_path)?;
            op(&mut fresh)?;
            Ok(retry_outcome)
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn run_with_self_heal_detailed<T, F>(
    db_path: &Path,
    op_name: &str,
    mut f: F,
) -> Result<(T, SelfHealOutcome), String>
where
    F: FnMut(&mut Connection) -> Result<T, String>,
{
    let mut out: Option<T> = None;
    let outcome = run_with_self_heal_dyn(db_path, op_name, &mut |conn| {
        out = Some(f(conn)?);
        Ok(())
    })?;
    let val = out.ok_or_msg("wiki-fts self-heal operation produced no result")?;
    Ok((val, outcome))
}

#[cfg(test)]
pub(crate) fn run_with_self_heal<T, F>(
    db_path: &Path,
    op_name: &str,
    f: F,
) -> Result<(T, bool), String>
where
    F: FnMut(&mut Connection) -> Result<T, String>,
{
    let (val, outcome) = run_with_self_heal_detailed(db_path, op_name, f)?;
    Ok((val, outcome.healed))
}

#[cfg(test)]
#[path = "wiki_fts_repair_tests.rs"]
mod tests;

#[cfg(test)]
mod w2d_repair_tests {
    use super::*;

    #[test]
    fn w2d_locked_word_in_path_does_not_suppress_corruption_and_quarantines_journal() {
        // 路径或文案含 "locked"/"unlocked" 但明确包含 SQLite 损坏标记时不得被误判为瞬态锁冲突
        assert!(is_sqlite_corruption_error(
            "D:/locked-books/wiki-fts.sqlite: database disk image is malformed"
        ));
        assert!(is_sqlite_corruption_error(
            "unlocked workspace failed with SQLITE_CORRUPT"
        ));
        // 真正的 SQLite 瞬态锁错误仍返回 false
        assert!(!is_sqlite_corruption_error("database is locked"));
        assert!(!is_sqlite_corruption_error(
            "SQLITE_BUSY: database is locked"
        ));

        // 伴随 -journal 文件随 -wal / -shm 一并隔离
        let dir = std::env::temp_dir().join(format!(
            "nb-wiki-fts-repair-journal-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        let db = dir.join("wiki-fts.sqlite");
        let wal = dir.join("wiki-fts.sqlite-wal");
        let shm = dir.join("wiki-fts.sqlite-shm");
        let journal = dir.join("wiki-fts.sqlite-journal");
        fs::write(&db, b"corrupt").unwrap();
        fs::write(&wal, b"wal").unwrap();
        fs::write(&shm, b"shm").unwrap();
        fs::write(&journal, b"journal").unwrap();

        let moved = quarantine_corrupt_wiki_fts_files_at_epoch(&db, 1_700_000_000_123, |s, d| {
            fs::rename(s, d)
        })
        .expect("quarantine ok")
        .expect("moved path");
        assert!(moved.is_file());
        assert!(!db.exists());
        assert!(!wal.exists());
        assert!(!shm.exists());
        assert!(!journal.exists());
        assert!(dir
            .join("wiki-fts.sqlite-journal.corrupt-1700000000123")
            .is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
