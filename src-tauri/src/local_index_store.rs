// SPDX-License-Identifier: MIT
//! Machine-local derived index storage mapped by stable project UUID.
//!
//! Keeps SQLite FTS5 (`wiki-fts.sqlite`), LanceDB (`lancedb/`), and cross-storage
//! Intent WAL (`wal/`) under `app_local_data_dir/project-indexes/<project-uuid>/`
//! so cloud-synced folders (OneDrive / iCloud / Dropbox) only hold plaintext
//! Markdown, JSON metadata, and atomic snapshots.

use std::collections::HashMap;
use std::fs::{self, File};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectIdentityFile {
    id: String,
    #[serde(default)]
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

    let tmp = meta_dir.join(format!(
        ".project-id-{}-{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let mut f = File::create(&tmp)
        .map_err(|e| format!("LOCAL_INDEX_WRITE_ERROR: create '{}': {e}", tmp.display()))?;
    if let Err(e) = f.write_all(&bytes).and_then(|()| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&tmp);
        return Err(format!("LOCAL_INDEX_WRITE_ERROR: '{}': {e}", tmp.display()));
    }
    drop(f);
    if let Err(e) = fs::rename(&tmp, &meta_file) {
        let _ = fs::remove_file(&tmp);
        // Concurrent writer may have created it first; re-read if now present.
        if let Some(raced) = read_project_uuid_if_present(project_root) {
            return Ok(raced);
        }
        return Err(format!(
            "LOCAL_INDEX_RENAME_ERROR: '{}' -> '{}': {e}",
            tmp.display(),
            meta_file.display()
        ));
    }
    Ok(id)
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

    #[cfg(not(test))]
    {
        resolve_os_default_local_data_dir()
    }
    #[cfg(test)]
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

#[cfg(not(test))]
fn resolve_os_default_local_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join("niko-buddy"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("Application Support")
                .join("niko-buddy")
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("niko-buddy"));
        }
        std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| {
            PathBuf::from(h)
                .join(".local")
                .join("share")
                .join("niko-buddy")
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
    let project_uuid = if create_identity_if_missing {
        ensure_project_uuid(project_root)?
    } else {
        read_project_uuid_if_present(project_root)
            .unwrap_or_else(|| deterministic_project_fallback_id(project_root))
    };
    let dir = base.join(PROJECT_INDEXES_SUBDIR).join(project_uuid);
    validate_managed_local_index_path(&base, &dir)?;
    Ok(Some(dir))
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
pub fn resolve_lancedb_dir(project_root: &Path) -> PathBuf {
    let create_id = project_root.is_dir();
    if let Ok(Some(local_dir)) = resolve_project_local_index_dir(project_root, create_id) {
        return local_dir.join(LANCEDB_DIR_NAME);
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

fn copy_dir_no_symlinks(src: &Path, dst: &Path) -> Result<(), String> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn ensures_uuid_and_routes_derived_indexes_into_local_app_data() {
        let proj_tmp = TempDir::new().unwrap();
        let local_tmp = TempDir::new().unwrap();
        let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

        let id1 = ensure_project_uuid(proj_tmp.path()).expect("create project uuid");
        assert!(is_valid_project_uuid(&id1));
        let id2 = ensure_project_uuid(proj_tmp.path()).expect("reload project uuid");
        assert_eq!(id1, id2);

        let (fts_path, is_local) =
            resolve_wiki_fts_db_path(proj_tmp.path(), true).expect("resolve fts");
        assert!(is_local);
        assert!(fts_path.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
        assert!(!fts_path.starts_with(proj_tmp.path()));

        let lance_dir = resolve_lancedb_dir(proj_tmp.path());
        assert!(lance_dir.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
        assert!(!lance_dir.starts_with(proj_tmp.path()));

        let wal_dir = resolve_wal_dir(proj_tmp.path());
        assert!(wal_dir.starts_with(local_tmp.path().join("project-indexes").join(&id1)));
    }

    #[test]
    fn migrates_legacy_lancedb_non_destructively_and_rejects_bad_uuids() {
        assert!(!is_valid_project_uuid(""));
        assert!(!is_valid_project_uuid(".."));
        assert!(!is_valid_project_uuid("a/b"));
        assert!(is_valid_project_uuid(
            "550e8400-e29b-41d4-a716-446655440000"
        ));

        let proj_tmp = TempDir::new().unwrap();
        let local_tmp = TempDir::new().unwrap();
        let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

        let legacy_file = proj_tmp
            .path()
            .join(".niko-buddy/lancedb/canon_meta.lance/data.bin");
        fs::create_dir_all(legacy_file.parent().unwrap()).unwrap();
        fs::write(&legacy_file, b"legacy-payload").unwrap();

        let local_lance = resolve_lancedb_dir(proj_tmp.path());
        let migrated = maybe_migrate_legacy_lancedb(proj_tmp.path(), &local_lance).unwrap();
        assert!(migrated);
        assert_eq!(
            fs::read(local_lance.join("canon_meta.lance/data.bin")).unwrap(),
            b"legacy-payload"
        );
        // Second call is idempotent no-op
        assert!(!maybe_migrate_legacy_lancedb(proj_tmp.path(), &local_lance).unwrap());
    }

    #[test]
    fn corrupt_project_json_fallback_path_validation_and_fts_registration_contracts() {
        let proj_tmp = TempDir::new().unwrap();
        let local_tmp = TempDir::new().unwrap();
        let _guard = set_local_index_root_override(Some(local_tmp.path().to_path_buf()));

        // 损坏的 project.json 绝不覆写，回退到确定性路径哈希 UUID
        let meta_dir = proj_tmp.path().join(PROJECT_META_DIR);
        fs::create_dir_all(&meta_dir).unwrap();
        let meta_file = meta_dir.join(PROJECT_IDENTITY_FILE);
        fs::write(&meta_file, b"{corrupt-project-json").unwrap();
        let fallback_id = ensure_project_uuid(proj_tmp.path()).unwrap();
        assert!(!fallback_id.is_empty());
        assert_eq!(fs::read(&meta_file).unwrap(), b"{corrupt-project-json");

        // validate_managed_local_index_path 拦截路径穿越与越界目录
        assert!(validate_managed_local_index_path(
            local_tmp.path(),
            &local_tmp.path().join("project-indexes/../escape")
        )
        .unwrap_err()
        .contains("LOCAL_INDEX_TRAVERSAL_REJECTED"));
        assert!(validate_managed_local_index_path(
            local_tmp.path(),
            &proj_tmp.path().join("outside")
        )
        .unwrap_err()
        .contains("LOCAL_INDEX_OUTSIDE_MANAGED_ROOT"));

        // create_identity_if_missing = false 与 FTS 路径注册查找
        let readonly_dir = resolve_project_local_index_dir(proj_tmp.path(), false)
            .unwrap()
            .unwrap();
        assert!(readonly_dir.starts_with(local_tmp.path().join(PROJECT_INDEXES_SUBDIR)));
        let (fts_db, is_local) = resolve_wiki_fts_db_path(proj_tmp.path(), false).unwrap();
        assert!(is_local);
        assert_eq!(
            lookup_registered_project_fts_db_path(&proj_tmp.path().to_string_lossy()),
            Some(fts_db)
        );
        assert!(lookup_registered_project_fts_db_path("").is_none());

        // 无本地目录覆盖时回退到临时 WAL 与项目内 legacy FTS
        drop(_guard);
        let _none_guard = set_local_index_root_override(None);
        let fallback_wal = resolve_wal_dir(proj_tmp.path());
        assert!(fallback_wal.to_string_lossy().contains("niko-buddy-wal"));
        let (_, is_local_after) = resolve_wiki_fts_db_path(proj_tmp.path(), false).unwrap();
        assert!(!is_local_after);
    }
}
