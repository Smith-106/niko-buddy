// SPDX-License-Identifier: GPL-3.0-only

//! `file_sync` 快照/队列持久化、SHA-256 元数据读取、项目队列锁与应用自写抑制子模块。
//! 自 `file_sync.rs` 剥离以保持单文件体积低于棘轮上限。

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use sha2::{Digest, Sha256};

use super::file_sync::{FileChangeQueue, FileChangeStatus, FileChangeTask, FileMeta, FileSnapshot};
use super::file_sync_watch::{
    normalize_rel_path, now_ms, path_key, read_json, should_watch_rel, write_json, SourceWatchRules,
};

pub(super) const SNAPSHOT_FILE: &str = ".niko-buddy/file-snapshot.json";
const QUEUE_FILE: &str = ".niko-buddy/file-change-queue.json";
const MAX_HASH_BYTES: u64 = 32 * 1024 * 1024;
const APP_WRITE_IGNORE_MS: i64 = 4_000;
/// 避开文件系统时间粒度（racy-mtime）窗口：仅当文件 mtime 明确早于当前及上次快照时间 2s 以上时跳过全文件 SHA-256。
const RACY_MTIME_WINDOW_MS: i64 = 2_000;

/// #120.1: 文件写入来源分类——仅桌面编辑器自写需要 4s 回声抑制，外部 MCP 写入必须允许触发 UI 刷新。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteOrigin {
    UiEditor,
    ExternalMcp,
}

static QUEUE_LOCKS: OnceLock<Mutex<BTreeMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
static APP_WRITE_IGNORES: OnceLock<Mutex<BTreeMap<String, (i64, WriteOrigin)>>> = OnceLock::new();

pub fn mark_app_write_path(path: &Path) {
    mark_app_write_path_with_origin(path, WriteOrigin::UiEditor);
}

pub fn mark_app_write_path_with_origin(path: &Path, origin: WriteOrigin) {
    let key = path_key(path);
    let now = now_ms();
    let mut ignores =
        crate::err_ctx::lock_recover(APP_WRITE_IGNORES.get_or_init(|| Mutex::new(BTreeMap::new())));
    ignores.retain(|_, (expires_at, _)| *expires_at > now);
    match origin {
        WriteOrigin::UiEditor => {
            ignores.insert(key, (now + APP_WRITE_IGNORE_MS, WriteOrigin::UiEditor));
        }
        WriteOrigin::ExternalMcp => {
            // 外部 MCP 写入不抑制 file-sync://changed，且清除同一路径上可能残留的 UI 自写抑制窗口。
            ignores.remove(&key);
        }
    }
}

#[cfg(test)]
pub(super) fn write_task_meta_to_snapshot(
    root: &Path,
    task: &FileChangeTask,
    meta: Option<FileMeta>,
) -> Result<(), String> {
    let mut snapshot = read_snapshot(root)?;
    match meta {
        Some(meta) => {
            snapshot.files.insert(task.path.clone(), meta);
        }
        None => {
            snapshot.files.remove(&task.path);
        }
    }
    snapshot.version = 1;
    snapshot.updated_at = now_ms();
    write_snapshot(root, &snapshot)
}

pub(super) fn reset_processing_tasks(root: &Path, project_id: &str) -> Result<(), String> {
    reset_processing_tasks_with(root, project_id, write_queue)
}

fn reset_processing_tasks_with(
    root: &Path,
    project_id: &str,
    write_fn: impl FnOnce(&Path, &FileChangeQueue) -> Result<(), String>,
) -> Result<(), String> {
    let mut queue = read_queue(root)?;
    let mut changed = false;
    queue.tasks.retain(|task| task.project_id == project_id);
    for task in &mut queue.tasks {
        if task.status == FileChangeStatus::Processing {
            task.status = FileChangeStatus::Pending;
            task.needs_rerun = false;
            task.error = None;
            task.updated_at = now_ms();
            changed = true;
        }
    }
    if changed {
        write_fn(root, &queue)?;
    }
    Ok(())
}

pub(super) fn read_meta(root: &Path, rel: &str) -> Result<Option<FileMeta>, String> {
    read_meta_with(root, rel, sha256_file_optional)
}

fn read_meta_with(
    root: &Path,
    rel: &str,
    read_hash: impl FnOnce(&Path) -> Result<Option<String>, String>,
) -> Result<Option<FileMeta>, String> {
    let path = root.join(rel);
    let meta = match fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("metadata failed for {rel}: {e}")),
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let hash = if size <= MAX_HASH_BYTES {
        match read_hash(&path)? {
            Some(digest) => Some(digest),
            None => return Ok(None),
        }
    } else {
        None
    };
    Ok(Some(FileMeta {
        hash,
        size,
        mtime_ms,
    }))
}

pub(super) fn file_meta_fast_from_metadata(meta: &fs::Metadata) -> Option<FileMeta> {
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some(FileMeta {
        hash: None,
        size,
        mtime_ms,
    })
}

pub(super) fn read_meta_fast(root: &Path, rel: &str) -> Result<Option<FileMeta>, String> {
    let path = root.join(rel);
    let meta = match fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("metadata failed for {rel}: {e}")),
    };
    Ok(file_meta_fast_from_metadata(&meta))
}

/// 在已持有快速元数据 `(size, mtime_ms)` 的前提下按需补算 SHA-256，避免重复 `fs::metadata`。
pub(super) fn hydrate_meta_hash(
    root: &Path,
    rel: &str,
    mut fast: FileMeta,
) -> Result<Option<FileMeta>, String> {
    if fast.size <= MAX_HASH_BYTES {
        let path = root.join(rel);
        match sha256_file_optional(&path)? {
            Some(digest) => fast.hash = Some(digest),
            None => return Ok(None),
        }
    }
    Ok(Some(fast))
}

#[cfg(test)]
fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) => return Err(format!("open failed for '{}': {e}", path.display())),
    };
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = match file.read(&mut buf) {
            Ok(n) => n,
            Err(e) => return Err(format!("read failed for '{}': {e}", path.display())),
        };
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn sha256_file_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::File::open(path) {
        Ok(mut file) => {
            let mut hasher = Sha256::new();
            let mut buf = [0_u8; 64 * 1024];
            loop {
                let n = match file.read(&mut buf) {
                    Ok(n) => n,
                    Err(e) => return Err(format!("read failed for '{}': {e}", path.display())),
                };
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            Ok(Some(format!("{:x}", hasher.finalize())))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("open failed for '{}': {e}", path.display())),
    }
}

pub(super) fn relative_watch_path(
    root: &Path,
    path: &Path,
    rules: &SourceWatchRules,
    size: Option<u64>,
) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let rel = normalize_rel_path(rel)?;
    if !should_watch_rel(&rel, rules) {
        return None;
    }
    if rel.starts_with("raw/sources/") && path.exists() {
        let max_bytes = rules.config.max_file_size_mb.saturating_mul(1024 * 1024);
        let size = size.or_else(|| fs::metadata(path).ok().map(|m| m.len()))?;
        if size > max_bytes {
            return None;
        }
    }
    Some(rel)
}

pub(super) fn read_snapshot(root: &Path) -> Result<FileSnapshot, String> {
    read_json(root.join(SNAPSHOT_FILE)).map(|mut s: FileSnapshot| {
        if s.version == 0 {
            s.version = 1;
        }
        s
    })
}

pub(super) fn write_snapshot(root: &Path, snapshot: &FileSnapshot) -> Result<(), String> {
    write_json(root.join(SNAPSHOT_FILE), snapshot)
}

pub(super) fn read_queue(root: &Path) -> Result<FileChangeQueue, String> {
    read_json(root.join(QUEUE_FILE)).map(|mut q: FileChangeQueue| {
        if q.version == 0 {
            q.version = 1;
        }
        q
    })
}

pub(super) fn write_queue(root: &Path, queue: &FileChangeQueue) -> Result<(), String> {
    write_json(root.join(QUEUE_FILE), queue)
}

pub(super) fn queue_lock_for(root: &Path) -> Arc<Mutex<()>> {
    let key = path_key(root);
    let mut locks =
        crate::err_ctx::lock_recover(QUEUE_LOCKS.get_or_init(|| Mutex::new(BTreeMap::new())));
    locks
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn with_queue_lock_dyn(
    root: &Path,
    f: &mut dyn FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let lock = queue_lock_for(root);
    let _guard = crate::err_ctx::lock_recover(&lock);
    f()
}

pub(super) fn with_queue_lock<T>(
    root: &Path,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut f = Some(f);
    let mut out: Option<T> = None;
    with_queue_lock_dyn(root, &mut || {
        if let Some(cb) = f.take() {
            out = Some(cb()?);
        }
        Ok(())
    })?;
    match out {
        Some(v) => Ok(v),
        None => Err("queue lock closure did not execute".to_string()),
    }
}

pub(super) fn is_app_write_ignored(path: &Path) -> bool {
    let key = path_key(path);
    let now = now_ms();
    let mut ignores =
        crate::err_ctx::lock_recover(APP_WRITE_IGNORES.get_or_init(|| Mutex::new(BTreeMap::new())));
    ignores.retain(|_, (expires_at, _)| *expires_at > now);
    ignores.iter().any(|(ignored, (_, origin))| {
        *origin == WriteOrigin::UiEditor
            && (key == *ignored || key.starts_with(&format!("{ignored}/")))
    })
}

pub(super) fn fast_meta_matches_snapshot_safely(
    old: Option<&FileMeta>,
    fast: &FileMeta,
    now: i64,
    snapshot_updated_at: i64,
) -> bool {
    let Some(old) = old else {
        return false;
    };
    if old.size != fast.size || old.mtime_ms != fast.mtime_ms {
        return false;
    }
    now.saturating_sub(fast.mtime_ms) > RACY_MTIME_WINDOW_MS
        && snapshot_updated_at.saturating_sub(fast.mtime_ms) > RACY_MTIME_WINDOW_MS
}

pub(super) fn resolve_task_meta_reuse_or_hash(
    root: &Path,
    task: &FileChangeTask,
) -> Result<Option<FileMeta>, String> {
    let Some(fast) = read_meta_fast(root, &task.path)? else {
        return Ok(None);
    };
    // 入队阶段已算好同 (size, mtime_ms) 的元数据与哈希时，仅在避开 2s racy-mtime 窗口后才复用，
    // 窗口内始终重算 SHA-256 以防同长同秒覆盖漏检。
    let now = now_ms();
    let hash_ready = task.hash_after.is_some() || fast.size > MAX_HASH_BYTES;
    let outside_racy_window = now.saturating_sub(fast.mtime_ms) > RACY_MTIME_WINDOW_MS
        && task.updated_at.saturating_sub(fast.mtime_ms) > RACY_MTIME_WINDOW_MS;
    if hash_ready
        && outside_racy_window
        && task.size == Some(fast.size)
        && task.mtime_ms == Some(fast.mtime_ms)
    {
        return Ok(Some(FileMeta {
            hash: task.hash_after.clone(),
            size: fast.size,
            mtime_ms: fast.mtime_ms,
        }));
    }
    hydrate_meta_hash(root, &task.path, fast)
}

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;
    use crate::commands::file_sync_watch::SourceWatchConfig;
    use std::path::PathBuf;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nb-w30-fsstore-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_task(
        id: &str,
        project_id: &str,
        path: &str,
        status: &str,
        needs_rerun: bool,
        error: Option<&str>,
    ) -> FileChangeTask {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "projectId": project_id,
            "path": path,
            "kind": "modified",
            "status": status,
            "hashBefore": null,
            "hashAfter": null,
            "size": 12,
            "mtimeMs": 1000,
            "createdAt": 1000,
            "updatedAt": 1000,
            "retryCount": 0,
            "error": error,
            "needsRerun": needs_rerun,
        }))
        .expect("deserialize FileChangeTask")
    }

    #[test]
    fn app_write_ignore_matches_exact_and_descendant_only() {
        let tmp = TempDirGuard::new("ignore");
        let target_dir = tmp.path.join("QM/chapters");
        let child = target_dir.join("ch-01.md");
        let sibling = tmp.path.join("QM/chapters-other/ch-01.md");

        assert!(!is_app_write_ignored(&target_dir));
        mark_app_write_path(&target_dir);
        assert!(is_app_write_ignored(&target_dir));
        assert!(is_app_write_ignored(&child));
        assert!(!is_app_write_ignored(&sibling));
    }

    #[test]
    fn snapshot_queue_and_task_reset_normalize_versions_and_state() {
        let tmp = TempDirGuard::new("snap-queue");

        // 缺失文件默认 version 归一化为 1
        let snap_default = read_snapshot(&tmp.path).unwrap();
        assert_eq!(snap_default.version, 1);
        assert!(snap_default.files.is_empty());

        // version: 0 归一化为 1，非 0 保留
        write_snapshot(
            &tmp.path,
            &FileSnapshot {
                version: 0,
                updated_at: 10,
                files: BTreeMap::new(),
            },
        )
        .unwrap();
        assert_eq!(read_snapshot(&tmp.path).unwrap().version, 1);
        write_snapshot(
            &tmp.path,
            &FileSnapshot {
                version: 2,
                updated_at: 20,
                files: BTreeMap::new(),
            },
        )
        .unwrap();
        assert_eq!(read_snapshot(&tmp.path).unwrap().version, 2);

        // write_task_meta_to_snapshot 插入与移除
        let t_meta = make_task("t1", "p1", "QM/a.md", "pending", false, None);
        let meta = FileMeta {
            hash: Some("abc".to_string()),
            size: 3,
            mtime_ms: 99,
        };
        write_task_meta_to_snapshot(&tmp.path, &t_meta, Some(meta)).unwrap();
        let after_ins = read_snapshot(&tmp.path).unwrap();
        assert_eq!(after_ins.version, 1);
        assert_eq!(after_ins.files["QM/a.md"].size, 3);

        write_task_meta_to_snapshot(&tmp.path, &t_meta, None).unwrap();
        assert!(!read_snapshot(&tmp.path)
            .unwrap()
            .files
            .contains_key("QM/a.md"));

        // 队列读写与 version 归一化
        assert_eq!(read_queue(&tmp.path).unwrap().version, 1);
        write_queue(
            &tmp.path,
            &FileChangeQueue {
                version: 0,
                tasks: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(read_queue(&tmp.path).unwrap().version, 1);
        write_queue(
            &tmp.path,
            &FileChangeQueue {
                version: 3,
                tasks: vec![
                    make_task("t-pend", "p1", "QM/p.md", "pending", false, None),
                    make_task("t-fail", "p1", "QM/f.md", "failed", false, Some("err")),
                ],
            },
        )
        .unwrap();
        assert_eq!(read_queue(&tmp.path).unwrap().version, 3);

        // 无 Processing 任务时不改写
        reset_processing_tasks(&tmp.path, "p1").unwrap();
        let q_unchanged = read_queue(&tmp.path).unwrap();
        assert_eq!(q_unchanged.tasks.len(), 2);
        assert_eq!(q_unchanged.tasks[1].status, FileChangeStatus::Failed);

        // 含 Processing 与跨项目任务：仅保留匹配项目并将 Processing 重置为 Pending
        write_queue(
            &tmp.path,
            &FileChangeQueue {
                version: 1,
                tasks: vec![
                    make_task("t-proc", "p1", "QM/a.md", "processing", true, Some("old")),
                    make_task("t-other", "p2", "QM/b.md", "processing", false, None),
                    make_task("t-keep", "p1", "QM/c.md", "pending", false, None),
                ],
            },
        )
        .unwrap();
        reset_processing_tasks(&tmp.path, "p1").unwrap();
        let q_reset = read_queue(&tmp.path).unwrap();
        assert_eq!(q_reset.tasks.len(), 2);
        assert_eq!(q_reset.tasks[0].status, FileChangeStatus::Pending);
        assert!(!q_reset.tasks[0].needs_rerun);
        assert!(q_reset.tasks[0].error.is_none());
        assert_eq!(q_reset.tasks[1].path, "QM/c.md");
    }

    #[test]
    fn metadata_sha256_watch_path_and_queue_lock_cover_all_branches() {
        let tmp = TempDirGuard::new("meta-lock");
        let other = TempDirGuard::new("outside");

        // read_meta / read_meta_fast: 缺失与目录返回 None
        assert!(read_meta(&tmp.path, "absent.md").unwrap().is_none());
        assert!(read_meta_fast(&tmp.path, "absent.md").unwrap().is_none());
        fs::create_dir_all(tmp.path.join("subdir")).unwrap();
        assert!(read_meta(&tmp.path, "subdir").unwrap().is_none());
        assert!(read_meta_fast(&tmp.path, "subdir").unwrap().is_none());

        // 小文件 SHA-256 精确值与 read_meta_fast 无 hash
        fs::write(tmp.path.join("hello.txt"), b"hello").unwrap();
        let m = read_meta(&tmp.path, "hello.txt").unwrap().unwrap();
        assert_eq!(m.size, 5);
        assert_eq!(
            m.hash.as_deref(),
            Some("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
        );
        assert!(m.mtime_ms > 0);
        let mf = read_meta_fast(&tmp.path, "hello.txt").unwrap().unwrap();
        assert_eq!(mf.size, 5);
        assert!(mf.hash.is_none());

        // sha256_file 缺失报错与多分片大文件 (> 64KB)
        assert!(sha256_file(&tmp.path.join("no-such"))
            .unwrap_err()
            .contains("open failed"));
        let big_path = tmp.path.join("big.bin");
        let big_data = vec![b'a'; 140_000];
        fs::write(&big_path, &big_data).unwrap();
        let big_hash = sha256_file(&big_path).unwrap();
        assert_eq!(big_hash.len(), 64);
        assert_eq!(big_hash, format!("{:x}", Sha256::digest(&big_data)));

        // relative_watch_path
        let cfg = SourceWatchConfig {
            max_file_size_mb: 1,
            ..Default::default()
        };
        let rules = SourceWatchRules::new(&cfg);
        assert!(
            relative_watch_path(&tmp.path, &other.path.join("wiki/a.md"), &rules, None).is_none()
        );
        assert!(relative_watch_path(
            &tmp.path,
            &tmp.path.join(".niko-buddy/a.json"),
            &rules,
            None
        )
        .is_none());
        assert_eq!(
            relative_watch_path(&tmp.path, &tmp.path.join("wiki/a.md"), &rules, None).as_deref(),
            Some("wiki/a.md")
        );
        let raw_src = tmp.path.join("raw/sources/note.md");
        fs::create_dir_all(raw_src.parent().unwrap()).unwrap();
        fs::write(&raw_src, b"source text").unwrap();
        assert_eq!(
            relative_watch_path(&tmp.path, &raw_src, &rules, Some(11)).as_deref(),
            Some("raw/sources/note.md")
        );
        assert!(relative_watch_path(&tmp.path, &raw_src, &rules, Some(2 * 1024 * 1024)).is_none());
        assert_eq!(
            relative_watch_path(&tmp.path, &raw_src, &rules, None).as_deref(),
            Some("raw/sources/note.md")
        );

        // queue_lock_for & with_queue_lock（含 poisoned 恢复）
        let l1 = queue_lock_for(&tmp.path);
        let l2 = queue_lock_for(&tmp.path);
        let l3 = queue_lock_for(&other.path);
        assert!(Arc::ptr_eq(&l1, &l2));
        assert!(!Arc::ptr_eq(&l1, &l3));
        assert_eq!(with_queue_lock(&tmp.path, || Ok(7usize)).unwrap(), 7);
        assert_eq!(
            with_queue_lock::<()>(&tmp.path, || Err("boom".to_string())).unwrap_err(),
            "boom"
        );
        let poison_lock = Arc::clone(&l3);
        let _ = std::thread::spawn(move || {
            let _g = poison_lock.lock().unwrap();
            panic!("poison queue lock");
        })
        .join();
        assert_eq!(with_queue_lock(&other.path, || Ok(99usize)).unwrap(), 99);
    }

    #[test]
    fn resolve_task_meta_rehashes_same_size_same_mtime_overwrite_within_racy_window() {
        let tmp = TempDirGuard::new("rev007-racy-task-meta");
        let rel = "wiki/ch-racy.md";
        let full = tmp.path.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(&full, b"aaaa1111").unwrap();
        let initial_modified = fs::metadata(&full).unwrap().modified().unwrap();
        let initial_meta = read_meta(&tmp.path, rel).unwrap().unwrap();

        // 在 2s racy-mtime 窗口内以等长新内容覆写并固定回完全相同的 mtime。
        fs::write(&full, b"bbbb2222").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&full)
            .unwrap()
            .set_modified(initial_modified)
            .unwrap();
        let fast_after = read_meta_fast(&tmp.path, rel).unwrap().unwrap();
        assert_eq!(fast_after.size, initial_meta.size);
        assert_eq!(fast_after.mtime_ms, initial_meta.mtime_ms);

        let mut task = make_task("t-racy", "p1", rel, "processing", false, None);
        task.hash_after = initial_meta.hash.clone();
        task.size = Some(initial_meta.size);
        task.mtime_ms = Some(initial_meta.mtime_ms);
        task.updated_at = now_ms();

        let resolved = resolve_task_meta_reuse_or_hash(&tmp.path, &task)
            .unwrap()
            .unwrap();
        let expected_new_hash = format!("{:x}", Sha256::digest(b"bbbb2222"));
        assert_eq!(
            resolved.hash.as_deref(),
            Some(expected_new_hash.as_str()),
            "2s racy-mtime 窗口内同长同 mtime 覆写必须重算 SHA-256 并检出新内容"
        );
        assert_ne!(resolved.hash, initial_meta.hash);
    }

    #[test]
    fn fast_meta_snapshot_safety_hydrate_and_cached_reuse_branches() {
        let tmp = TempDirGuard::new("fast-meta-reuse");
        let fast = FileMeta {
            hash: None,
            size: 10,
            mtime_ms: 10_000,
        };
        // old=None, size mismatch, mtime mismatch, inside racy window, outside window
        assert!(!fast_meta_matches_snapshot_safely(
            None, &fast, 20_000, 20_000
        ));
        let diff_size = FileMeta {
            hash: Some("h".into()),
            size: 11,
            mtime_ms: 10_000,
        };
        assert!(!fast_meta_matches_snapshot_safely(
            Some(&diff_size),
            &fast,
            20_000,
            20_000
        ));
        let diff_mtime = FileMeta {
            hash: Some("h".into()),
            size: 10,
            mtime_ms: 9_999,
        };
        assert!(!fast_meta_matches_snapshot_safely(
            Some(&diff_mtime),
            &fast,
            20_000,
            20_000
        ));
        let same = FileMeta {
            hash: Some("h".into()),
            size: 10,
            mtime_ms: 10_000,
        };
        assert!(!fast_meta_matches_snapshot_safely(
            Some(&same),
            &fast,
            10_500,
            20_000
        ));
        assert!(fast_meta_matches_snapshot_safely(
            Some(&same),
            &fast,
            20_000,
            20_000
        ));

        // hydrate_meta_hash: missing file, oversized fast meta, normal file
        assert!(hydrate_meta_hash(&tmp.path, "absent.md", fast.clone())
            .unwrap()
            .is_none());
        let huge_fast = FileMeta {
            hash: None,
            size: MAX_HASH_BYTES + 1,
            mtime_ms: 10_000,
        };
        let huge_out = hydrate_meta_hash(&tmp.path, "absent-huge.bin", huge_fast)
            .unwrap()
            .expect("oversized skips sha256");
        assert!(huge_out.hash.is_none());

        let rel = "wiki/ch-old.md";
        let full = tmp.path.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(&full, b"cached body").unwrap();
        let old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        fs::OpenOptions::new()
            .write(true)
            .open(&full)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        let fast_real = read_meta_fast(&tmp.path, rel).unwrap().unwrap();
        let hydrated = hydrate_meta_hash(&tmp.path, rel, fast_real.clone())
            .unwrap()
            .unwrap();
        assert!(hydrated.hash.is_some());

        // resolve_task_meta_reuse_or_hash: missing file returns None; outside racy window reuses cached hash
        let missing_task = make_task("t-miss", "p1", "wiki/no-such.md", "pending", false, None);
        assert!(resolve_task_meta_reuse_or_hash(&tmp.path, &missing_task)
            .unwrap()
            .is_none());

        let mut cached_task = make_task("t-reuse", "p1", rel, "processing", false, None);
        cached_task.hash_after = Some("precomputed-reuse-digest".to_string());
        cached_task.size = Some(fast_real.size);
        cached_task.mtime_ms = Some(fast_real.mtime_ms);
        cached_task.updated_at = now_ms();
        let reused = resolve_task_meta_reuse_or_hash(&tmp.path, &cached_task)
            .unwrap()
            .unwrap();
        assert_eq!(reused.hash.as_deref(), Some("precomputed-reuse-digest"));
    }
}

#[cfg(test)]
#[path = "file_sync_store_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "file_sync_store_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "file_sync_store_w3c5_tests.rs"]
mod w3c5_tests;
