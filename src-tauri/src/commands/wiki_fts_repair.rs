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
use crate::err_ctx::ResultCtxExt;

use super::{bump_write_gen_and_evict, init_write_connection, wiki_fts_lock_key};

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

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
    lower.contains("database disk image is malformed")
        || lower.contains("file is not a database")
        || lower.contains("malformed database schema")
        || lower.contains("malformed inverted index")
        || lower.contains("database corruption")
        || lower.contains("sqlite_corrupt")
        || lower.contains("sqlite_notadb")
        || lower.contains("quick_check")
}

pub(super) fn verify_sqlite_quick_check(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA quick_check(1)")
        .ctx("SQLite quick_check 准备失败")?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .ctx("SQLite quick_check 执行失败")?;
    let mut issues = Vec::new();
    let mut row_count = 0usize;
    for item in rows {
        let val = item.ctx("SQLite quick_check 读取结果失败")?;
        row_count += 1;
        if !val.eq_ignore_ascii_case("ok") {
            issues.push(val);
        }
    }
    if row_count == 0 {
        return Err("SQLite quick_check 未返回任何结果".to_string());
    }
    if !issues.is_empty() {
        return Err(format!(
            "SQLite quick_check 检测到损坏: {}",
            issues.join("; ")
        ));
    }
    Ok(())
}

pub(super) fn quarantine_corrupt_wiki_fts_files(db_path: &Path) -> Result<Option<PathBuf>, String> {
    bump_write_gen_and_evict(&wiki_fts_lock_key(db_path));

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

    let parent = db_path
        .parent()
        .ok_or_else(|| format!("wiki-fts 数据库路径缺少父目录: {}", db_path.display()))?;
    let file_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("wiki-fts 数据库文件名无效: {}", db_path.display()))?;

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
        seq = seq
            .checked_add(1)
            .ok_or_else(|| "隔离文件名序号溢出".to_string())?;
    }

    fs::rename(db_path, &candidate).ctx_path("隔离损坏 wiki-fts 数据库失败", db_path)?;

    for sidecar_ext in ["-wal", "-shm"] {
        let sidecar_src = parent.join(format!("{file_name}{sidecar_ext}"));
        match fs::symlink_metadata(&sidecar_src) {
            Ok(sidecar_meta) => {
                if metadata_is_symlink_or_reparse_point(&sidecar_meta)
                    || !sidecar_meta.file_type().is_file()
                {
                    log::warn!(
                        "[wiki-fts] skipping non-regular sidecar during quarantine: {}",
                        sidecar_src.display()
                    );
                    continue;
                }
                let sidecar_dst = parent.join(format!("{file_name}{sidecar_ext}.{suffix}"));
                if let Err(err) = fs::rename(&sidecar_src, &sidecar_dst) {
                    log::warn!(
                        "[wiki-fts] failed to quarantine sidecar {} -> {}: {err}",
                        sidecar_src.display(),
                        sidecar_dst.display()
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                log::warn!(
                    "[wiki-fts] failed to inspect sidecar {}: {err}",
                    sidecar_src.display()
                );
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

pub(super) fn open_write_connection_with_self_heal(db_path: &Path) -> Result<Connection, String> {
    if has_corrupt_sqlite_header(db_path) {
        log::warn!(
            "[wiki-fts] detected corrupt SQLite header before open; quarantining DB and sidecars"
        );
        let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
        let fresh = init_write_connection(db_path)?;
        verify_sqlite_quick_check(&fresh)?;
        return Ok(fresh);
    }

    let first_attempt = (|| -> Result<Connection, String> {
        let conn = init_write_connection(db_path)?;
        if let Err(err) = verify_sqlite_quick_check(&conn) {
            drop(conn);
            return Err(err);
        }
        Ok(conn)
    })();

    match first_attempt {
        Ok(conn) => Ok(conn),
        Err(err) if is_sqlite_corruption_error(&err) => {
            log::warn!(
                "[wiki-fts] detected SQLite corruption on open/quick_check ({err}); quarantining and recreating clean DB"
            );
            let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
            let fresh = init_write_connection(db_path)?;
            verify_sqlite_quick_check(&fresh)?;
            Ok(fresh)
        }
        Err(err) => Err(err),
    }
}

pub(super) fn run_with_self_heal<T, F>(db_path: &Path, op_name: &str, mut f: F) -> Result<T, String>
where
    F: FnMut(&mut Connection) -> Result<T, String>,
{
    let mut conn = open_write_connection_with_self_heal(db_path)?;
    match f(&mut conn) {
        Ok(val) => Ok(val),
        Err(err) if is_sqlite_corruption_error(&err) => {
            drop(conn);
            log::warn!(
                "[wiki-fts] {op_name} failed with SQLite corruption ({err}); quarantining and retrying once"
            );
            let _ = quarantine_corrupt_wiki_fts_files(db_path)?;
            let mut fresh = init_write_connection(db_path)?;
            verify_sqlite_quick_check(&fresh)?;
            f(&mut fresh)
        }
        Err(err) => Err(err),
    }
}
