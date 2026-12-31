// SPDX-License-Identifier: MIT
//! Machine-local derived index storage mapped by stable project UUID.
//!
//! Keeps SQLite FTS5 (`wiki-fts.sqlite`), LanceDB (`lancedb/`), and cross-storage
//! Intent WAL (`wal/`) under `app_local_data_dir/project-indexes/<project-uuid>/`
//! so cloud-synced folders (OneDrive / iCloud / Dropbox) only hold plaintext
//! Markdown, JSON metadata, and atomic snapshots.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, metadata_is_symlink_or_reparse_point,
};
use crate::fs_scope;

const PROJECT_INDEXES_SUBDIR: &str = "project-indexes";
const PROJECT_META_DIR: &str = ".niko-buddy";
const PROJECT_IDENTITY_FILE: &str = "project.json";
const WIKI_FTS_DB_FILE: &str = "wiki-fts.sqlite";
const LANCEDB_DIR_NAME: &str = "lancedb";
const WAL_DIR_NAME: &str = "wal";
const ENV_LOCAL_INDEX_DIR: &str = "NIKO_BUDDY_LOCAL_INDEX_DIR";

#[cfg(not(test))]
static LOCAL_INDEX_OVERRIDE_SERIAL: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(not(test))]
static LOCAL_INDEX_ROOT_OVERRIDE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
#[cfg(test)]
std::thread_local! {
    static TEST_LOCAL_INDEX_ROOT_OVERRIDE: std::cell::RefCell<Option<Option<PathBuf>>> =
        const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
static TEST_LOCAL_INDEX_PROJECT_OVERRIDES: OnceLock<Mutex<HashMap<String, PathBuf>>> =
    OnceLock::new();
static PROJECT_FTS_PATH_INDEX: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
static FALLBACK_MIGRATION_DONE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static LEGACY_LANCEDB_MIGRATION_DONE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static FTS_MIGRATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(not(any(test, feature = "test-vault-stub")))]
const APP_LOCAL_DATA_FALLBACK_DIR_NAME: &str = "com.niko-buddy.app";
const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

fn deserialize_created_at<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    match value {
        None | Some(serde_json::Value::Null) => Ok(String::new()),
        Some(serde_json::Value::String(s)) => Ok(s),
        Some(serde_json::Value::Number(n)) => Ok(n.to_string()),
        Some(other) => Err(serde::de::Error::custom(format!(
            "invalid createdAt type: {other}"
        ))),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectIdentityFile {
    id: String,
    #[serde(default, deserialize_with = "deserialize_created_at")]
    created_at: String,
}

/// RAII test guard for overriding machine-local derived index root in tests.
/// Under `#[cfg(test)]`, the override is thread-local so concurrent tests never collide.
pub struct LocalIndexRootOverrideGuard {
    #[cfg(not(test))]
    previous: Option<PathBuf>,
    #[cfg(not(test))]
    _serial_guard: std::sync::MutexGuard<'static, ()>,
    #[cfg(test)]
    previous: Option<Option<PathBuf>>,
}

impl Drop for LocalIndexRootOverrideGuard {
    fn drop(&mut self) {
        #[cfg(not(test))]
        {
            let lock = LOCAL_INDEX_ROOT_OVERRIDE.get_or_init(|| Mutex::new(None));
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            *guard = self.previous.take();
        }
        #[cfg(test)]
        {
            let prev = self.previous.take();
            TEST_LOCAL_INDEX_ROOT_OVERRIDE.with(|cell| {
                *cell.borrow_mut() = prev;
            });
        }
    }
}

/// RAII test guard for overriding the machine-local derived index base directory
/// only for a single project root (safe across tokio `spawn_blocking` threads without
/// leaking into unrelated parallel tests).
#[cfg(test)]
pub(crate) struct LocalIndexProjectOverrideGuard {
    project_key: String,
    previous: Option<PathBuf>,
}

#[cfg(test)]
impl Drop for LocalIndexProjectOverrideGuard {
    fn drop(&mut self) {
        let map = TEST_LOCAL_INDEX_PROJECT_OVERRIDES.get_or_init(|| Mutex::new(HashMap::new()));
        let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = self.previous.take() {
            guard.insert(self.project_key.clone(), prev);
        } else {
            guard.remove(&self.project_key);
        }
    }
}

/// Install an explicit machine-local derived index base directory and restore
/// the prior override on drop (intended for tests and crash-recovery harnesses).
pub fn set_local_index_root_override(dir: Option<PathBuf>) -> LocalIndexRootOverrideGuard {
    #[cfg(not(test))]
    {
        let serial_guard = LOCAL_INDEX_OVERRIDE_SERIAL
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let lock = LOCAL_INDEX_ROOT_OVERRIDE.get_or_init(|| Mutex::new(None));
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous = guard.clone();
        *guard = dir;
        LocalIndexRootOverrideGuard {
            previous,
            _serial_guard: serial_guard,
        }
    }
    #[cfg(test)]
    {
        let previous = TEST_LOCAL_INDEX_ROOT_OVERRIDE.with(|cell| cell.replace(Some(dir)));
        LocalIndexRootOverrideGuard { previous }
    }
}

/// Install a machine-local derived index base override scoped strictly to `project_root`.
#[cfg(test)]
pub(crate) fn set_local_index_root_override_for_project(
    project_root: &Path,
    dir: PathBuf,
) -> LocalIndexProjectOverrideGuard {
    let project_key = normalize_project_key(project_root);
    let map = TEST_LOCAL_INDEX_PROJECT_OVERRIDES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    let previous = guard.insert(project_key.clone(), dir);
    LocalIndexProjectOverrideGuard {
        project_key,
        previous,
    }
}

fn normalize_project_key(project_root: &Path) -> String {
    let normalized = project_root.to_string_lossy().trim().replace('\\', "/");
    #[cfg(windows)]
    let normalized = normalized.trim_start_matches("//?/").to_ascii_lowercase();
    normalized.trim_end_matches('/').to_string()
}

/// Validate a project UUID / identifier segment before using it as a directory name.
pub fn is_valid_project_uuid(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed == "." || trimmed == ".." {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Deterministic fallback identifier derived from canonical project path
/// (used for read-only lookups before `.niko-buddy/project.json` exists).
pub fn deterministic_project_fallback_id(project_root: &Path) -> String {
    let key = normalize_project_key(project_root);
    let digest = Sha256::digest(key.as_bytes());
    let hex_str = hex::encode(&digest[..12]);
    format!("proj-{hex_str}")
}

fn read_project_uuid_if_present(project_root: &Path) -> Option<String> {
    let meta_file = project_root
        .join(PROJECT_META_DIR)
        .join(PROJECT_IDENTITY_FILE);
    let meta = fs::symlink_metadata(&meta_file).ok()?;
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&meta_file).ok()?;
    let parsed: ProjectIdentityFile = serde_json::from_str(&raw).ok()?;
    if is_valid_project_uuid(&parsed.id) {
        Some(parsed.id.trim().to_string())
    } else {
        None
    }
}

/// Read `.niko-buddy/project.json` or atomically create it with a new UUIDv4.
/// Matches `src/lib/project-identity.ts` format (`{ id, createdAt }`).
pub fn ensure_project_uuid(project_root: &Path) -> Result<String, String> {
    if let Some(existing) = read_project_uuid_if_present(project_root) {
        return Ok(existing);
    }

    let meta_dir = project_root.join(PROJECT_META_DIR);
    let meta_file = meta_dir.join(PROJECT_IDENTITY_FILE);
    if let Ok(meta) = fs::symlink_metadata(&meta_file) {
        if metadata_is_symlink_or_reparse_point(&meta) {
            return Err(format!(
                "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
                meta_file.display()
            ));
        }
        // File exists but was unreadable/corrupt — avoid clobbering existing file;
        // fall back to deterministic path-based UUID.
        return Ok(deterministic_project_fallback_id(project_root));
    }

    fs::create_dir_all(&meta_dir).map_err(|e| {
        format!(
            "LOCAL_INDEX_MKDIR_ERROR: failed to create '{}': {e}",
            meta_dir.display()
        )
    })?;
    let id = uuid::Uuid::new_v4().to_string();
    let payload = ProjectIdentityFile {
        id: id.clone(),
        created_at: Utc::now().to_rfc3339(),
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("LOCAL_INDEX_SERIALIZE_ERROR: {e}"))?;

    // #202.9: 使用无覆写原语 `OpenOptions::create_new(true)` 创建 `.niko-buddy/project.json`，
    // 防止并发首次打开时 `fs::rename` 静默覆写胜者 UUID 导致本机索引目录分裂。
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&meta_file)
    {
        Ok(mut f) => {
            if let Err(e) = f.write_all(&bytes).and_then(|()| f.sync_all()) {
                drop(f);
                let _ = fs::remove_file(&meta_file);
                return Err(format!(
                    "LOCAL_INDEX_WRITE_ERROR: '{}': {e}",
                    meta_file.display()
                ));
            }
            Ok(id)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            // 并发胜者刚创建文件，可能仍在写/刷盘；短暂轮询回读胜者 UUID。
            for attempt in 0..20 {
                if let Some(raced) = read_project_uuid_if_present(project_root) {
                    return Ok(raced);
                }
                if attempt < 19 {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            }
            if let Ok(meta) = fs::symlink_metadata(&meta_file) {
                if metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
                        meta_file.display()
                    ));
                }
            }
            Ok(deterministic_project_fallback_id(project_root))
        }
        Err(e) => Err(format!(
            "LOCAL_INDEX_WRITE_ERROR: create '{}': {e}",
            meta_file.display()
        )),
    }
}

/// Resolve the machine-local base directory (`app_local_data_dir`) for derived indexes.
///
/// Priority:
/// 1. Explicit runtime/test override (`set_local_index_root_override`)
/// 2. `fs_scope::get_app_dirs().app_local_data_dir` (always populated in Tauri desktop app)
/// 3. Environment variable `NIKO_BUDDY_LOCAL_INDEX_DIR`
/// 4. OS local data directory in non-test builds (`%LOCALAPPDATA%/niko-buddy`, etc.)
pub fn resolve_local_index_base() -> Option<PathBuf> {
    #[cfg(not(test))]
    {
        if let Some(override_dir) = LOCAL_INDEX_ROOT_OVERRIDE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Some(override_dir);
        }
    }
    #[cfg(test)]
    {
        if let Some(override_opt) =
            TEST_LOCAL_INDEX_ROOT_OVERRIDE.with(|cell| cell.borrow().clone())
        {
            return override_opt;
        }
    }

    if let Some(app_local) = fs_scope::get_app_dirs().and_then(|d| d.app_local_data_dir) {
        return Some(app_local);
    }

    if let Ok(env_dir) = std::env::var(ENV_LOCAL_INDEX_DIR) {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }

    if let Some(portable_dir) = crate::commands::app_runtime_info::resolve_portable_data_dir() {
        return Some(portable_dir);
    }

    // #121.2: `#[cfg(test)]` 与 `--features test-vault-stub`（含集成测试）严禁回落至宿主机真实 `%LOCALAPPDATA%`
    #[cfg(not(any(test, feature = "test-vault-stub")))]
    {
        resolve_os_default_local_data_dir()
    }
    #[cfg(any(test, feature = "test-vault-stub"))]
    {
        None
    }
}

/// Resolve the machine-local base directory for a specific `project_root`,
/// honoring per-project test overrides before falling back to `resolve_local_index_base()`.
pub fn resolve_local_index_base_for_project(project_root: &Path) -> Option<PathBuf> {
    #[cfg(test)]
    {
        let key = normalize_project_key(project_root);
        if !key.is_empty() {
            let map = TEST_LOCAL_INDEX_PROJECT_OVERRIDES.get_or_init(|| Mutex::new(HashMap::new()));
            let guard = map.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(dir) = guard.get(&key) {
                return Some(dir.clone());
            }
        }
    }
    #[cfg(not(test))]
    let _ = project_root;
    resolve_local_index_base()
}

#[cfg(not(any(test, feature = "test-vault-stub")))]
fn resolve_os_default_local_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join(APP_LOCAL_DATA_FALLBACK_DIR_NAME))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("Application Support")
                .join(APP_LOCAL_DATA_FALLBACK_DIR_NAME)
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join(APP_LOCAL_DATA_FALLBACK_DIR_NAME));
        }
        std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| {
            PathBuf::from(h)
                .join(".local")
                .join("share")
                .join(APP_LOCAL_DATA_FALLBACK_DIR_NAME)
        })
    }
}

/// Validate a path inside the managed local index root (blocks traversal and symlinks).
pub fn validate_managed_local_index_path(base: &Path, target: &Path) -> Result<(), String> {
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "LOCAL_INDEX_TRAVERSAL_REJECTED: '{}'",
            target.display()
        ));
    }
    let managed_root = base.join(PROJECT_INDEXES_SUBDIR);
    if !target.starts_with(&managed_root) {
        return Err(format!(
            "LOCAL_INDEX_OUTSIDE_MANAGED_ROOT: '{}' outside '{}'",
            target.display(),
            managed_root.display()
        ));
    }
    if managed_root.exists() {
        assert_no_symlink_in_ancestors(&managed_root, target)?;
    }
    Ok(())
}

/// Resolve the per-project machine-local derived index directory
/// `<app_local_data_dir>/project-indexes/<project-uuid>`, or `None` when running
/// in isolated test mode without a configured local data directory.
pub fn resolve_project_local_index_dir(
    project_root: &Path,
    create_identity_if_missing: bool,
) -> Result<Option<PathBuf>, String> {
    let Some(base) = resolve_local_index_base_for_project(project_root) else {
        return Ok(None);
    };
    let fallback_id = deterministic_project_fallback_id(project_root);
    let project_uuid = if create_identity_if_missing {
        ensure_project_uuid(project_root)?
    } else {
        read_project_uuid_if_present(project_root).unwrap_or_else(|| fallback_id.clone())
    };
    let dir = base.join(PROJECT_INDEXES_SUBDIR).join(&project_uuid);
    validate_managed_local_index_path(&base, &dir)?;
    if create_identity_if_missing && project_uuid != fallback_id {
        let _ = maybe_migrate_fallback_local_index(&base, &fallback_id, &project_uuid, &dir)?;
    }
    Ok(Some(dir))
}

fn migrate_dir_component_if_missing(
    base: &Path,
    src_dir: &Path,
    dst_dir: &Path,
    target_root: &Path,
    component_tag: &str,
) -> Result<bool, String> {
    match fs::symlink_metadata(dst_dir) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                dst_dir.display()
            ));
        }
    }
    let src_meta = match fs::symlink_metadata(src_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                src_dir.display()
            ));
        }
    };
    if metadata_is_symlink_or_reparse_point(&src_meta) {
        return Err(format!(
            "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
            src_dir.display()
        ));
    }
    if !src_meta.is_dir() {
        return Ok(false);
    }
    validate_managed_local_index_path(base, src_dir)?;
    validate_managed_local_index_path(base, dst_dir)?;
    fs::create_dir_all(target_root)
        .map_err(|e| format!("LOCAL_INDEX_MKDIR_ERROR: '{}': {e}", target_root.display()))?;
    let tmp_dir = target_root.join(format!(
        ".migrate-{component_tag}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    if let Err(e) = copy_dir_no_symlinks(src_dir, &tmp_dir) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp_dir, dst_dir) {
        let _ = fs::remove_dir_all(&tmp_dir);
        if dst_dir.exists() {
            return Ok(false);
        }
        return Err(format!(
            "LOCAL_INDEX_RENAME_ERROR: '{}' -> '{}': {e}",
            tmp_dir.display(),
            dst_dir.display()
        ));
    }
    Ok(true)
}

fn is_valid_sqlite_file(path: &Path) -> bool {
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 16];
    std::io::Read::read_exact(&mut f, &mut header).is_ok() && &header == SQLITE_HEADER_MAGIC
}

/// 若源库为有效 SQLite 数据库且存在 `-wal`，先执行 `PRAGMA wal_checkpoint(TRUNCATE)`
/// 将已提交事务合并回主库单文件，降低迁移阶段 sidecar 撕裂风险。
fn try_checkpoint_sqlite_wal_truncate(db_path: &Path) {
    let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
    if !wal_path.is_file() || !is_valid_sqlite_file(db_path) {
        return;
    }
    if let Ok(conn) = rusqlite::Connection::open(db_path) {
        let _ = conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
    }
}

fn cleanup_staged_fts_files(tmp_main: &Path, sidecars: &[(PathBuf, PathBuf)]) {
    let _ = fs::remove_file(tmp_main);
    for (tmp_side, _) in sidecars {
        let _ = fs::remove_file(tmp_side);
    }
}

fn stage_fts_sidecars_for_migration(
    base: &Path,
    src_db: &Path,
    dst_db: &Path,
    target_dir: &Path,
    nonce: &str,
) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let mut staged_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["-wal", "-shm"] {
        let src_side = PathBuf::from(format!("{}{}", src_db.to_string_lossy(), suffix));
        let dst_side = PathBuf::from(format!("{}{}", dst_db.to_string_lossy(), suffix));
        let side_meta = match fs::symlink_metadata(&src_side) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                cleanup_staged_fts_files(&PathBuf::new(), &staged_sidecars);
                return Err(format!(
                    "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                    src_side.display()
                ));
            }
        };
        if metadata_is_symlink_or_reparse_point(&side_meta) {
            cleanup_staged_fts_files(&PathBuf::new(), &staged_sidecars);
            return Err(format!(
                "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
                src_side.display()
            ));
        }
        if side_meta.is_file() && side_meta.len() > 0 {
            if let Err(e) = validate_managed_local_index_path(base, &src_side)
                .and_then(|()| validate_managed_local_index_path(base, &dst_side))
            {
                cleanup_staged_fts_files(&PathBuf::new(), &staged_sidecars);
                return Err(e);
            }
            let tmp_side = target_dir.join(format!(".migrate-wiki-fts-{nonce}{suffix}.tmp"));
            if let Err(e) = fs::copy(&src_side, &tmp_side) {
                let _ = fs::remove_file(&tmp_side);
                cleanup_staged_fts_files(&PathBuf::new(), &staged_sidecars);
                return Err(format!(
                    "LOCAL_INDEX_COPY_ERROR: '{}' -> '{}': {e}",
                    src_side.display(),
                    tmp_side.display()
                ));
            }
            staged_sidecars.push((tmp_side, dst_side));
        }
    }
    Ok(staged_sidecars)
}

fn migrate_fts_component_if_missing(
    base: &Path,
    fallback_dir: &Path,
    target_dir: &Path,
) -> Result<bool, String> {
    let _migration_guard = FTS_MIGRATION_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let src_db = fallback_dir.join(WIKI_FTS_DB_FILE);
    let dst_db = target_dir.join(WIKI_FTS_DB_FILE);
    match fs::symlink_metadata(&dst_db) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                dst_db.display()
            ));
        }
    }
    let src_meta = match fs::symlink_metadata(&src_db) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                src_db.display()
            ));
        }
    };
    if metadata_is_symlink_or_reparse_point(&src_meta) {
        return Err(format!(
            "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
            src_db.display()
        ));
    }
    if !src_meta.is_file() {
        return Ok(false);
    }
    validate_managed_local_index_path(base, &src_db)?;
    validate_managed_local_index_path(base, &dst_db)?;
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("LOCAL_INDEX_MKDIR_ERROR: '{}': {e}", target_dir.display()))?;

    // #137.1: 迁移前尽量执行 WAL TRUNCATE checkpoint 合并已提交事务至主库。
    try_checkpoint_sqlite_wal_truncate(&src_db);

    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let tmp_db = target_dir.join(format!(".migrate-wiki-fts-{nonce}.tmp"));
    if let Err(e) = fs::copy(&src_db, &tmp_db) {
        let _ = fs::remove_file(&tmp_db);
        return Err(format!(
            "LOCAL_INDEX_COPY_ERROR: '{}' -> '{}': {e}",
            src_db.display(),
            tmp_db.display()
        ));
    }
    let staged_sidecars =
        match stage_fts_sidecars_for_migration(base, &src_db, &dst_db, target_dir, &nonce) {
            Ok(list) => list,
            Err(e) => {
                let _ = fs::remove_file(&tmp_db);
                return Err(e);
            }
        };

    if fs::symlink_metadata(&dst_db).is_ok() {
        cleanup_staged_fts_files(&tmp_db, &staged_sidecars);
        return Ok(false);
    }

    if let Err(e) = fs::rename(&tmp_db, &dst_db) {
        cleanup_staged_fts_files(&tmp_db, &staged_sidecars);
        if dst_db.exists() {
            return Ok(false);
        }
        return Err(format!(
            "LOCAL_INDEX_RENAME_ERROR: '{}' -> '{}': {e}",
            tmp_db.display(),
            dst_db.display()
        ));
    }

    let mut moved_sidecars: Vec<PathBuf> = Vec::new();
    for (idx, (tmp_side, dst_side)) in staged_sidecars.iter().enumerate() {
        if fs::symlink_metadata(dst_side).is_ok() {
            let _ = fs::remove_file(tmp_side);
            continue;
        }
        if let Err(e) = fs::rename(tmp_side, dst_side) {
            // #137.1: sidecar rename 失败时回滚已移动的主库与 sidecar，防止下次跳过迁移永久丢失 -wal 事务。
            for (rem_tmp, _) in &staged_sidecars[idx..] {
                let _ = fs::remove_file(rem_tmp);
            }
            for moved in moved_sidecars.iter().rev() {
                let _ = fs::remove_file(moved);
            }
            let _ = fs::remove_file(&dst_db);
            return Err(format!(
                "LOCAL_INDEX_RENAME_ERROR: '{}' -> '{}': {e}",
                tmp_side.display(),
                dst_side.display()
            ));
        }
        moved_sidecars.push(dst_side.clone());
    }
    Ok(true)
}

/// Non-destructive per-component migration from `project-indexes/<fallback_id>` to
/// `project-indexes/<target_uuid>` (keeps source untouched for crash safety and never
/// overwrites existing target components).
fn maybe_migrate_fallback_local_index(
    base: &Path,
    fallback_id: &str,
    target_uuid: &str,
    target_dir: &Path,
) -> Result<bool, String> {
    let cache_key = format!(
        "{}|{}|{}",
        normalize_project_key(base),
        fallback_id,
        target_uuid
    );
    {
        let done = FALLBACK_MIGRATION_DONE.get_or_init(|| Mutex::new(HashSet::new()));
        if done
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&cache_key)
        {
            return Ok(false);
        }
    }

    let fallback_dir = base.join(PROJECT_INDEXES_SUBDIR).join(fallback_id);
    let meta = match fs::symlink_metadata(&fallback_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "LOCAL_INDEX_STAT_ERROR: '{}': {e}",
                fallback_dir.display()
            ));
        }
    };
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
            fallback_dir.display()
        ));
    }
    if !meta.is_dir() {
        return Ok(false);
    }

    validate_managed_local_index_path(base, &fallback_dir)?;
    validate_managed_local_index_path(base, target_dir)?;

    let mut migrated = false;
    migrated |= migrate_dir_component_if_missing(
        base,
        &fallback_dir.join(LANCEDB_DIR_NAME),
        &target_dir.join(LANCEDB_DIR_NAME),
        target_dir,
        LANCEDB_DIR_NAME,
    )?;
    migrated |= migrate_fts_component_if_missing(base, &fallback_dir, target_dir)?;
    migrated |= migrate_dir_component_if_missing(
        base,
        &fallback_dir.join(WAL_DIR_NAME),
        &target_dir.join(WAL_DIR_NAME),
        target_dir,
        WAL_DIR_NAME,
    )?;

    let done = FALLBACK_MIGRATION_DONE.get_or_init(|| Mutex::new(HashSet::new()));
    done.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(cache_key);
    Ok(migrated)
}

/// Record the active FTS DB path associated with a project root so pool eviction
/// always releases local-index SQLite handles even when stored outside the project folder.
pub fn register_project_fts_db_path(project_root: &Path, db_path: &Path) {
    let key = normalize_project_key(project_root);
    if key.is_empty() {
        return;
    }
    let map = PROJECT_FTS_PATH_INDEX.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(key, db_path.to_path_buf());
}

/// Look up any registered machine-local FTS DB path for a given project path string.
pub fn lookup_registered_project_fts_db_path(project_path: &str) -> Option<PathBuf> {
    let key = normalize_project_key(Path::new(project_path));
    if key.is_empty() {
        return None;
    }
    let map = PROJECT_FTS_PATH_INDEX.get_or_init(|| Mutex::new(HashMap::new()));
    let guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard.get(&key).cloned()
}

/// Resolve the SQLite FTS5 database path for a project:
/// - Default (production / local index configured): `<app_local_data_dir>/project-indexes/<uuid>/wiki-fts.sqlite`
/// - Fallback (isolated unit test without `app_local_data_dir`): `<project>/.niko-buddy/wiki-fts.sqlite`
pub fn resolve_wiki_fts_db_path(
    project_root: &Path,
    create_identity_if_missing: bool,
) -> Result<(PathBuf, bool), String> {
    if let Some(local_dir) =
        resolve_project_local_index_dir(project_root, create_identity_if_missing)?
    {
        let db_path = local_dir.join(WIKI_FTS_DB_FILE);
        register_project_fts_db_path(project_root, &db_path);
        return Ok((db_path, true));
    }
    let legacy = project_root.join(PROJECT_META_DIR).join(WIKI_FTS_DB_FILE);
    register_project_fts_db_path(project_root, &legacy);
    Ok((legacy, false))
}

/// Resolve the LanceDB directory for a project:
/// - Default (production / local index configured): `<app_local_data_dir>/project-indexes/<uuid>/lancedb`
/// - Fallback (isolated unit test without `app_local_data_dir`): `<project>/.niko-buddy/lancedb`
///
/// When local index storage is active and the project exists on disk, idempotently
/// migrates any legacy `<project>/.niko-buddy/lancedb` into the local directory once.
pub fn resolve_lancedb_dir(project_root: &Path) -> PathBuf {
    let create_id = project_root.is_dir();
    if let Ok(Some(local_dir)) = resolve_project_local_index_dir(project_root, create_id) {
        let local_lancedb = local_dir.join(LANCEDB_DIR_NAME);
        if create_id {
            let cache_key = format!(
                "{}|{}",
                normalize_project_key(project_root),
                normalize_project_key(&local_lancedb)
            );
            let done_set = LEGACY_LANCEDB_MIGRATION_DONE.get_or_init(|| Mutex::new(HashSet::new()));
            let already_checked = done_set
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&cache_key);
            if !already_checked {
                match maybe_migrate_legacy_lancedb(project_root, &local_lancedb) {
                    Ok(_) => {
                        done_set
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(cache_key);
                    }
                    Err(err) => {
                        log::warn!(
                            "[local_index_store] legacy LanceDB migration failed for '{}': {err}",
                            project_root.display()
                        );
                    }
                }
            }
        }
        return local_lancedb;
    }
    project_root.join(PROJECT_META_DIR).join(LANCEDB_DIR_NAME)
}

/// Read-only resolution of the LanceDB directory for a project:
/// never creates `.niko-buddy/project.json` or runs fallback migrations, and
/// falls back to the pre-migration `proj-<hash>/lancedb` directory if present.
pub fn resolve_lancedb_dir_readonly(project_root: &Path) -> PathBuf {
    if let Some(base) = resolve_local_index_base_for_project(project_root) {
        if let Ok(Some(local_dir)) = resolve_project_local_index_dir(project_root, false) {
            let primary = local_dir.join(LANCEDB_DIR_NAME);
            if primary.is_dir() {
                return primary;
            }
            let fallback_id = deterministic_project_fallback_id(project_root);
            let fallback = base
                .join(PROJECT_INDEXES_SUBDIR)
                .join(fallback_id)
                .join(LANCEDB_DIR_NAME);
            if fallback != primary
                && validate_managed_local_index_path(&base, &fallback).is_ok()
                && fallback.is_dir()
            {
                return fallback;
            }
            return primary;
        }
    }
    project_root.join(PROJECT_META_DIR).join(LANCEDB_DIR_NAME)
}

/// Resolve the Intent WAL directory for a project:
/// - Default (production / local index configured): `<app_local_data_dir>/project-indexes/<uuid>/wal`
/// - Fallback (isolated unit test without `app_local_data_dir`): `<temp_dir>/niko-buddy-wal/<path-hash>`
///   so synced or bare test directories never accumulate unexpected WAL scratch folders.
pub fn resolve_wal_dir(project_root: &Path) -> PathBuf {
    if let Ok(Some(local_dir)) = resolve_project_local_index_dir(project_root, false) {
        return local_dir.join(WAL_DIR_NAME);
    }
    let fallback_id = deterministic_project_fallback_id(project_root);
    std::env::temp_dir()
        .join("niko-buddy-wal")
        .join(fallback_id)
}

/// One-time non-destructive migration of legacy `<project>/.niko-buddy/lancedb`
/// into `<app_local_data_dir>/project-indexes/<uuid>/lancedb` when local index
/// storage is active and the local target does not yet exist.
pub fn maybe_migrate_legacy_lancedb(
    project_root: &Path,
    local_lancedb_dir: &Path,
) -> Result<bool, String> {
    let legacy_dir = project_root.join(PROJECT_META_DIR).join(LANCEDB_DIR_NAME);
    if legacy_dir == local_lancedb_dir || local_lancedb_dir.exists() || !legacy_dir.is_dir() {
        return Ok(false);
    }
    let meta = fs::symlink_metadata(&legacy_dir)
        .map_err(|e| format!("LOCAL_INDEX_STAT_ERROR: '{}': {e}", legacy_dir.display()))?;
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Ok(false);
    }

    copy_dir_no_symlinks(&legacy_dir, local_lancedb_dir)?;
    Ok(true)
}

pub(crate) fn copy_dir_no_symlinks(src: &Path, dst: &Path) -> Result<(), String> {
    let src_meta = fs::symlink_metadata(src)
        .map_err(|e| format!("LOCAL_INDEX_STAT_ERROR: '{}': {e}", src.display()))?;
    if metadata_is_symlink_or_reparse_point(&src_meta) {
        return Err(format!(
            "LOCAL_INDEX_SYMLINK_REJECTED: refusing symlink '{}'",
            src.display()
        ));
    }
    fs::create_dir_all(dst)
        .map_err(|e| format!("LOCAL_INDEX_MKDIR_ERROR: '{}': {e}", dst.display()))?;
    for entry_res in fs::read_dir(src)
        .map_err(|e| format!("LOCAL_INDEX_READDIR_ERROR: '{}': {e}", src.display()))?
    {
        let entry = entry_res.map_err(|e| format!("LOCAL_INDEX_ENTRY_ERROR: {e}"))?;
        let src_path = entry.path();
        let meta = match fs::symlink_metadata(&src_path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if metadata_is_symlink_or_reparse_point(&meta) {
            continue;
        }
        let dst_path = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_no_symlinks(&src_path, &dst_path)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|e| {
                format!(
                    "LOCAL_INDEX_COPY_ERROR: '{}' -> '{}': {e}",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
        }
    }
    Ok(())
}

/// Remove legacy SQLite FTS5 files from `<project>/.niko-buddy/wiki-fts.sqlite*`
/// once the project's FTS index is hosted in machine-local `app_local_data_dir`,
/// eliminating OneDrive/iCloud WAL/SHM tearing risks.
pub fn cleanup_legacy_synced_fts_files(project_root: &Path) {
    let legacy_base = project_root.join(PROJECT_META_DIR).join(WIKI_FTS_DB_FILE);
    for suffix in ["", "-wal", "-shm"] {
        let candidate = PathBuf::from(format!("{}{}", legacy_base.to_string_lossy(), suffix));
        if let Ok(meta) = fs::symlink_metadata(&candidate) {
            if !metadata_is_symlink_or_reparse_point(&meta) && meta.is_file() {
                let _ = fs::remove_file(&candidate);
            }
        }
    }
}

/// Idempotent project-open hook (#200.6): migrates legacy `<project>/.niko-buddy/lancedb`
/// and legacy `<project>/.niko-buddy/wiki-fts.sqlite*` into machine-local storage, and
/// cleans up legacy synced FTS files only after the local copy is verified in place.
pub fn ensure_legacy_indexes_migrated(project_root: &Path) -> Result<(), String> {
    if !project_root.is_dir() {
        return Ok(());
    }
    let Some(base) = resolve_local_index_base_for_project(project_root) else {
        return Ok(());
    };
    let Some(local_dir) = resolve_project_local_index_dir(project_root, true)? else {
        return Ok(());
    };

    let local_lancedb = local_dir.join(LANCEDB_DIR_NAME);
    let _ = maybe_migrate_legacy_lancedb(project_root, &local_lancedb)?;

    let legacy_meta_dir = project_root.join(PROJECT_META_DIR);
    let legacy_fts = legacy_meta_dir.join(WIKI_FTS_DB_FILE);
    let local_fts = local_dir.join(WIKI_FTS_DB_FILE);
    if legacy_fts.is_file() {
        if !local_fts.is_file() {
            // Checkpoint legacy WAL before copying to machine-local dir.
            try_checkpoint_sqlite_wal_truncate(&legacy_fts);
            validate_managed_local_index_path(&base, &local_fts)?;
            fs::create_dir_all(&local_dir)
                .map_err(|e| format!("LOCAL_INDEX_MKDIR_ERROR: '{}': {e}", local_dir.display()))?;
            let tmp_fts = local_dir.join(format!(
                ".migrate-legacy-fts-{}.tmp",
                uuid::Uuid::new_v4().simple()
            ));
            if let Err(e) = fs::copy(&legacy_fts, &tmp_fts) {
                let _ = fs::remove_file(&tmp_fts);
                return Err(format!(
                    "LOCAL_INDEX_COPY_ERROR: '{}' -> '{}': {e}",
                    legacy_fts.display(),
                    tmp_fts.display()
                ));
            }
            if let Err(e) = fs::rename(&tmp_fts, &local_fts) {
                let _ = fs::remove_file(&tmp_fts);
                if !local_fts.is_file() {
                    return Err(format!(
                        "LOCAL_INDEX_RENAME_ERROR: '{}' -> '{}': {e}",
                        tmp_fts.display(),
                        local_fts.display()
                    ));
                }
            }
        }
        if local_fts.is_file() {
            cleanup_legacy_synced_fts_files(project_root);
        }
    }
    Ok(())
}

fn is_leaked_test_virtual_path(vpath: &str) -> bool {
    let lower = vpath.replace('\\', "/").to_ascii_lowercase();
    lower.contains("/temp/qmai_")
        || lower.contains("/tmp/qmai_")
        || lower.contains("/temp/niko-buddy-")
        || lower.contains("/tmp/niko-buddy-")
        || lower.contains("/temp/niko-kg-refs-")
        || lower.contains("/.tmp")
}

/// Remove leaked test index directories under `<base_dir>/project-indexes/` (#121.2).
/// Only deletes a directory when its `wiki-fts.sqlite` exclusively references temp test
/// paths (and never touches user project indexes or symlinks).
pub fn cleanup_leaked_test_project_indexes(base_dir: &Path) -> Result<usize, String> {
    let root = base_dir.join(PROJECT_INDEXES_SUBDIR);
    if !root.is_dir() {
        return Ok(0);
    }
    let mut removed = 0usize;
    let entries = fs::read_dir(&root)
        .map_err(|e| format!("LOCAL_INDEX_READDIR_ERROR: '{}': {e}", root.display()))?;
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let dir = entry.path();
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
            continue;
        }
        if validate_managed_local_index_path(base_dir, &dir).is_err() {
            continue;
        }
        let fts_db = dir.join(WIKI_FTS_DB_FILE);
        if !fts_db.is_file() || !is_valid_sqlite_file(&fts_db) {
            continue;
        }
        let is_test_only = rusqlite::Connection::open_with_flags(
            &fts_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()
        .and_then(|conn| {
            let mut stmt = conn
                .prepare("SELECT virtual_path FROM wiki_docs LIMIT 32")
                .ok()?;
            let paths: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .ok()?
                .filter_map(|r| r.ok())
                .collect();
            Some(!paths.is_empty() && paths.iter().all(|p| is_leaked_test_virtual_path(p)))
        })
        .unwrap_or(false);
        if is_test_only && fs::remove_dir_all(&dir).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 单个未注册孤儿派生索引目录的只读探测结果（Issue #210-8）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrphanProjectIndexEntry {
    pub dir_name: String,
    pub path: String,
    pub size_bytes: u64,
    pub has_lancedb: bool,
    pub has_wiki_fts: bool,
}

/// `<app_local_data_dir>/project-indexes/` 孤儿索引探测/清理汇总报告（Issue #210-8）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrphanProjectIndexesReport {
    pub index_root: String,
    pub total_orphan_count: usize,
    pub total_orphan_bytes: u64,
    pub removed_count: usize,
    pub orphans: Vec<OrphanProjectIndexEntry>,
}

fn dir_size_bytes_no_symlink(root: &Path) -> u64 {
    const MAX_WALK_ENTRIES: usize = 50_000;
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    let mut seen = 0usize;
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            seen += 1;
            if seen > MAX_WALK_ENTRIES {
                return total;
            }
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if metadata_is_symlink_or_reparse_point(&meta) {
                continue;
            }
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                stack.push(p);
            }
        }
    }
    total
}

fn collect_known_project_index_ids(known_project_roots: &[PathBuf]) -> HashSet<String> {
    let mut ids = HashSet::new();
    for root in known_project_roots {
        ids.insert(deterministic_project_fallback_id(root));
        if let Some(uuid) = read_project_uuid_if_present(root) {
            ids.insert(uuid);
        }
        if let Ok(canon) = fs::canonicalize(root) {
            ids.insert(deterministic_project_fallback_id(&canon));
            if let Some(uuid) = read_project_uuid_if_present(&canon) {
                ids.insert(uuid);
            }
        }
    }
    ids
}

/// 只读探测 `<base_dir>/project-indexes/` 下未关联任何已知项目的孤儿派生索引目录（Issue #210-8）。
/// 严禁跟随符号链接/重解析点；仅统计位于 `project-indexes/` 内的合法直接子目录。
pub fn detect_orphan_project_indexes(
    base_dir: &Path,
    known_project_roots: &[PathBuf],
) -> Result<OrphanProjectIndexesReport, String> {
    let root = base_dir.join(PROJECT_INDEXES_SUBDIR);
    let root_display = root.to_string_lossy().to_string();
    if !root.is_dir() {
        return Ok(OrphanProjectIndexesReport {
            index_root: root_display,
            total_orphan_count: 0,
            total_orphan_bytes: 0,
            removed_count: 0,
            orphans: Vec::new(),
        });
    }
    let known_ids = collect_known_project_index_ids(known_project_roots);
    let mut orphans = Vec::new();
    let entries = fs::read_dir(&root)
        .map_err(|e| format!("LOCAL_INDEX_READDIR_ERROR: '{}': {e}", root.display()))?;
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let dir = entry.path();
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
            continue;
        }
        if validate_managed_local_index_path(base_dir, &dir).is_err() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().into_owned();
        if known_ids.contains(&dir_name) {
            continue;
        }
        let size_bytes = dir_size_bytes_no_symlink(&dir);
        let has_lancedb = dir.join(LANCEDB_DIR_NAME).is_dir();
        let has_wiki_fts = dir.join(WIKI_FTS_DB_FILE).is_file();
        orphans.push(OrphanProjectIndexEntry {
            dir_name,
            path: dir.to_string_lossy().to_string(),
            size_bytes,
            has_lancedb,
            has_wiki_fts,
        });
    }
    orphans.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.dir_name.cmp(&b.dir_name))
    });
    let total_orphan_bytes = orphans
        .iter()
        .fold(0u64, |acc, item| acc.saturating_add(item.size_bytes));
    let total_orphan_count = orphans.len();
    Ok(OrphanProjectIndexesReport {
        index_root: root_display,
        total_orphan_count,
        total_orphan_bytes,
        removed_count: 0,
        orphans,
    })
}

/// 清理 `<base_dir>/project-indexes/` 下未注册的孤儿派生索引目录（支持 `dry_run` 预览；Issue #210-8）。
pub fn cleanup_orphan_project_indexes(
    base_dir: &Path,
    known_project_roots: &[PathBuf],
    dry_run: bool,
) -> Result<OrphanProjectIndexesReport, String> {
    let mut report = detect_orphan_project_indexes(base_dir, known_project_roots)?;
    if dry_run {
        return Ok(report);
    }
    let mut removed = 0usize;
    for orphan in &report.orphans {
        let target = PathBuf::from(&orphan.path);
        if validate_managed_local_index_path(base_dir, &target).is_err() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&target) else {
            continue;
        };
        if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
            continue;
        }
        if fs::remove_dir_all(&target).is_ok() {
            removed += 1;
        }
    }
    report.removed_count = removed;
    Ok(report)
}

#[cfg(test)]
#[path = "local_index_store_tests.rs"]
mod tests;
