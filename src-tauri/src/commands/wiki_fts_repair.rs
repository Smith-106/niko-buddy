// SPDX-License-Identifier: GPL-3.0-only

//! SQLite FTS5 损坏检测与自愈隔离辅助模块。
//!
//! 当检测到 `wiki-fts.sqlite` 头部或 B-tree 损坏（`SQLITE_CORRUPT` / `SQLITE_NOTADB` /
//! `PRAGMA quick_check(1)` 失败）时，先驱逐全部只读连接句柄并将损坏主库及 `-wal`/`-shm`
//! 伴随文件重命名隔离为 `.corrupt-<epoch_ms>`，再打开全新干净数据库完成写入或重建。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

use crate::agent_gate_policy::metadata_is_symlink_or_reparse_point;
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::{bump_write_gen_and_evict, init_write_connection, wiki_fts_lock_key};

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";
pub(super) const SQLITE_CORRUPT_QUICK_CHECK_MARKER: &str = "SQLITE_CORRUPT_QUICK_CHECK:";

fn has_corrupt_sqlite_header(db_path: &Path) -> bool {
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
        || lower.contains("locked")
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

pub(super) fn verify_sqlite_quick_check(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA quick_check(1)")
        .ctx("SQLite 完整性校验准备失败")?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .ctx("SQLite 完整性校验执行失败")?;
    let mut issues = Vec::new();
    let mut row_count = 0usize;
    for item in rows {
        let val = item.ctx("SQLite 完整性校验读取结果失败")?;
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

pub(super) fn quarantine_corrupt_wiki_fts_files(db_path: &Path) -> Result<Option<PathBuf>, String> {
    quarantine_corrupt_wiki_fts_files_dyn(db_path, &mut |src, dst| fs::rename(src, dst))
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
    quarantine_corrupt_wiki_fts_files_dyn(db_path, &mut rename_fn)
}

fn quarantine_corrupt_wiki_fts_files_dyn(
    db_path: &Path,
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

    let parent = db_path.parent().ok_or_fmt(format_args!(
        "wiki-fts 数据库路径缺少父目录: {}",
        db_path.display()
    ))?;
    let file_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_fmt(format_args!(
            "wiki-fts 数据库文件名无效: {}",
            db_path.display()
        ))?;

    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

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

    for sidecar_ext in ["-wal", "-shm"] {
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
                        "隔离 wiki-fts 伴随文件失败（已回滚主库，拒绝遗留陈旧 WAL/SHM） {} -> {}: {err}",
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

pub(super) fn open_write_connection_with_self_heal(
    db_path: &Path,
) -> Result<(Connection, bool), String> {
    if has_corrupt_sqlite_header(db_path) {
        log::warn!(
            "[wiki-fts] detected corrupt SQLite header before open; quarantining DB and sidecars"
        );
        let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
        let fresh = init_write_connection(db_path)?;
        verify_sqlite_quick_check(&fresh)?;
        return Ok((fresh, true));
    }

    match try_open_and_verify_write_connection(db_path) {
        Ok(conn) => Ok((conn, false)),
        Err(err) if is_sqlite_corruption_error(&err) => {
            log::warn!(
                "[wiki-fts] detected SQLite corruption on open/quick_check ({err}); quarantining and recreating clean DB"
            );
            let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
            let fresh = init_write_connection(db_path)?;
            verify_sqlite_quick_check(&fresh)?;
            Ok((fresh, true))
        }
        Err(err) => Err(err),
    }
}

fn run_with_self_heal_dyn(
    db_path: &Path,
    op_name: &str,
    op: &mut dyn FnMut(&mut Connection) -> Result<(), String>,
) -> Result<bool, String> {
    let (mut conn, opened_healed) = open_write_connection_with_self_heal(db_path)?;
    match op(&mut conn) {
        Ok(()) => Ok(opened_healed),
        Err(err) if is_sqlite_corruption_error(&err) => {
            drop(conn);
            log::warn!(
                "[wiki-fts] {op_name} failed with SQLite corruption ({err}); quarantining and retrying once"
            );
            let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
            let mut fresh = init_write_connection(db_path)?;
            verify_sqlite_quick_check(&fresh)?;
            op(&mut fresh)?;
            Ok(true)
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn run_with_self_heal<T, F>(
    db_path: &Path,
    op_name: &str,
    mut f: F,
) -> Result<(T, bool), String>
where
    F: FnMut(&mut Connection) -> Result<T, String>,
{
    let mut out: Option<T> = None;
    let healed = run_with_self_heal_dyn(db_path, op_name, &mut |conn| {
        out = Some(f(conn)?);
        Ok(())
    })?;
    let val = out.ok_or_msg("wiki-fts self-heal operation produced no result")?;
    Ok((val, healed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-wiki-fts-repair-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn header_and_error_classification_cover_all_predicates() {
        let dir = temp_dir("predicates");
        let missing = dir.join("missing.sqlite");
        assert!(!has_corrupt_sqlite_header(&missing));
        assert!(!has_corrupt_sqlite_header(&dir));

        let empty = dir.join("empty.sqlite");
        fs::write(&empty, b"").unwrap();
        assert!(!has_corrupt_sqlite_header(&empty));

        let short = dir.join("short.sqlite");
        fs::write(&short, b"abc").unwrap();
        assert!(has_corrupt_sqlite_header(&short));

        let bad_magic = dir.join("bad.sqlite");
        fs::write(&bad_magic, b"NOT_SQLITE_HEADER_BYTES").unwrap();
        assert!(has_corrupt_sqlite_header(&bad_magic));

        let valid = dir.join("valid.sqlite");
        fs::write(&valid, SQLITE_HEADER_MAGIC).unwrap();
        assert!(!has_corrupt_sqlite_header(&valid));

        for locked in [
            "database is locked",
            "SQLITE_BUSY",
            "database table is locked",
            "database schema is locked",
            "resource locked",
        ] {
            assert!(!is_sqlite_corruption_error(locked), "{locked}");
        }
        for corrupt in [
            "SQLITE_CORRUPT_QUICK_CHECK: bad btree",
            "database disk image is malformed",
            "file is not a database",
            "malformed database schema",
            "malformed inverted index",
            "database corruption detected",
            "SQLITE_CORRUPT",
            "SQLITE_NOTADB",
            "page malformed",
        ] {
            assert!(is_sqlite_corruption_error(corrupt), "{corrupt}");
        }
        assert!(!is_sqlite_corruption_error("permission denied"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quarantine_handles_not_found_non_file_collision_retry_and_sidecar_rollback() {
        let dir = temp_dir("quarantine");
        let missing = dir.join("none.sqlite");
        assert_eq!(
            quarantine_corrupt_wiki_fts_files(&missing).expect("missing ok"),
            None
        );

        let dir_db = dir.join("dir.sqlite");
        fs::create_dir_all(&dir_db).unwrap();
        assert!(quarantine_corrupt_wiki_fts_files(&dir_db).is_err());

        #[cfg(unix)]
        {
            let target = dir.join("real.sqlite");
            fs::write(&target, b"junk").unwrap();
            let sym = dir.join("sym.sqlite");
            std::os::unix::fs::symlink(&target, &sym).unwrap();
            assert!(quarantine_corrupt_wiki_fts_files(&sym).is_err());
        }

        let db = dir.join("wiki-fts.sqlite");
        let wal = dir.join("wiki-fts.sqlite-wal");
        let shm = dir.join("wiki-fts.sqlite-shm");
        fs::write(&db, b"corrupt-db").unwrap();
        fs::write(&wal, b"corrupt-wal").unwrap();
        fs::write(&shm, b"corrupt-shm").unwrap();
        let attempts = Cell::new(0u32);
        let quarantined = quarantine_corrupt_wiki_fts_files_with(&db, |src, dst| {
            let n = attempts.get();
            attempts.set(n + 1);
            if n == 0 {
                return Err(std::io::Error::from_raw_os_error(32));
            }
            fs::rename(src, dst)
        })
        .expect("retryable rename ok")
        .expect("quarantined path");
        assert!(!db.exists());
        assert!(!wal.exists());
        assert!(!shm.exists());
        assert!(quarantined.exists());

        let db2 = dir.join("exhaust.sqlite");
        fs::write(&db2, b"corrupt-db2").unwrap();
        let err = quarantine_corrupt_wiki_fts_files_with(&db2, |_src, _dst| {
            Err(std::io::Error::from_raw_os_error(32))
        })
        .expect_err("exhausted retries must fail");
        assert!(err.contains("隔离损坏"));

        let db3 = dir.join("rollback-dir.sqlite");
        let wal3 = dir.join("rollback-dir.sqlite-wal");
        fs::write(&db3, b"primary").unwrap();
        fs::create_dir_all(&wal3).unwrap();
        let err3 = quarantine_corrupt_wiki_fts_files(&db3).expect_err("dir sidecar must rollback");
        assert!(err3.contains("已回滚主库"));
        assert!(db3.exists());

        let db4 = dir.join("rollback-shm.sqlite");
        let wal4 = dir.join("rollback-shm.sqlite-wal");
        let shm4 = dir.join("rollback-shm.sqlite-shm");
        fs::write(&db4, b"primary4").unwrap();
        fs::write(&wal4, b"wal4").unwrap();
        fs::write(&shm4, b"shm4").unwrap();
        let err4 = quarantine_corrupt_wiki_fts_files_with(&db4, |src, dst| {
            if src.to_string_lossy().ends_with("-shm") {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "blocked shm",
                ));
            }
            fs::rename(src, dst)
        })
        .expect_err("shm rename failure must rollback");
        assert!(err4.contains("已回滚主库"));
        assert!(db4.exists());
        assert!(wal4.exists());

        let db5 = dir.join("rollback-fail.sqlite");
        let wal5 = dir.join("rollback-fail.sqlite-wal");
        let shm5 = dir.join("rollback-fail.sqlite-shm");
        fs::write(&db5, b"primary5").unwrap();
        fs::write(&wal5, b"wal5").unwrap();
        fs::write(&shm5, b"shm5").unwrap();
        let step = Cell::new(0u32);
        let _ = quarantine_corrupt_wiki_fts_files_with(&db5, |src, dst| {
            let n = step.get();
            step.set(n + 1);
            if n < 2 {
                fs::rename(src, dst)
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "fail shm and rollback",
                ))
            }
        })
        .expect_err("must report error even if rollback fails");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn self_heal_recovers_corrupt_header_and_runtime_corruption_and_propagates_other_errors() {
        let dir = temp_dir("self-heal");
        let db = dir.join("wiki-fts.sqlite");
        fs::write(&db, b"totally-corrupt-header-data-0123456789").unwrap();

        let (conn, healed) =
            open_write_connection_with_self_heal(&db).expect("corrupt header self-heal");
        assert!(healed);
        verify_sqlite_quick_check(&conn).expect("fresh db passes quick_check");
        drop(conn);

        let (conn2, healed2) = open_write_connection_with_self_heal(&db).expect("clean open");
        assert!(!healed2);
        drop(conn2);

        let calls = Cell::new(0u32);
        let (val, healed3) = run_with_self_heal(&db, "test-op", |_c| {
            let n = calls.get();
            calls.set(n + 1);
            if n == 0 {
                Err("database disk image is malformed".to_string())
            } else {
                Ok(42usize)
            }
        })
        .expect("retry after corruption succeeds");
        assert_eq!(val, 42);
        assert!(healed3);
        assert_eq!(calls.get(), 2);

        let err = run_with_self_heal(&db, "test-op-noncorrupt", |_c| -> Result<(), String> {
            Err("database is locked".to_string())
        })
        .expect_err("non-corruption error must propagate");
        assert!(err.contains("database is locked"));

        // Corrupt B-tree page with valid SQLite header triggers quick_check failure & self-heal
        let btree_db = dir.join("btree-corrupt.sqlite");
        {
            let conn = Connection::open(&btree_db).expect("create btree db");
            conn.execute_batch(
                "PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE; CREATE TABLE t(x TEXT); INSERT INTO t VALUES (zeroblob(6000));",
            )
            .expect("seed btree db");
        }
        let mut raw_bytes = fs::read(&btree_db).expect("read btree db");
        assert!(raw_bytes.len() >= 8192);
        for b in &mut raw_bytes[4096..4200] {
            *b = 0xFF;
        }
        fs::write(&btree_db, &raw_bytes).expect("write corrupted btree page");
        assert!(!has_corrupt_sqlite_header(&btree_db));
        let (healed_conn, was_healed) =
            open_write_connection_with_self_heal(&btree_db).expect("btree corruption self-heal");
        assert!(was_healed);
        verify_sqlite_quick_check(&healed_conn).expect("healed btree db ok");
        drop(healed_conn);

        // Non-corruption open error (directory path) propagates directly
        let dir_as_db = dir.join("dir-db");
        fs::create_dir_all(&dir_as_db).unwrap();
        assert!(open_write_connection_with_self_heal(&dir_as_db).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
