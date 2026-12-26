use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg(not(windows))]
use super::mcp_stdio::resolve_unix_executable;
use super::mcp_stdio::{
    check_resolved_program_gate, validate_spawn_env, validate_spawn_inputs,
    McpStdioRegisteredEntry, McpStdioSpawnOptions,
};
#[cfg(windows)]
use super::mcp_stdio_windows::{build_windows_search_paths, resolve_windows_launch};
use crate::err_ctx::{lock_recover, ResultCtxExt};

pub(super) const MCP_STDIO_REGISTRY_VERSION: u32 = 1;
pub(super) const MCP_STDIO_INTERNAL_DIR: &str = ".rust-internal";
pub(super) const MCP_STDIO_REGISTRY_FILE: &str = "mcp-stdio-registry.json";

const REGISTRY_CACHE_MAX_ENTRIES: usize = 16;

struct CachedRegistryEntries {
    mtime: Option<SystemTime>,
    len: u64,
    entries: Vec<McpStdioRegisteredEntry>,
}

static REGISTRY_FILE_LOCK: Mutex<()> = Mutex::new(());
static REGISTRY_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedRegistryEntries>>> = OnceLock::new();

fn registry_cache() -> &'static Mutex<HashMap<PathBuf, CachedRegistryEntries>> {
    REGISTRY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn evict_registry_cache(registry_path: &Path) {
    let mut guard = lock_recover(registry_cache());
    guard.remove(registry_path);
}

fn store_registry_cache(
    registry_path: &Path,
    mtime: Option<SystemTime>,
    len: u64,
    entries: Vec<McpStdioRegisteredEntry>,
) {
    let mut guard = lock_recover(registry_cache());
    if guard.len() >= REGISTRY_CACHE_MAX_ENTRIES && !guard.contains_key(registry_path) {
        if let Some(victim) = guard.keys().next().cloned() {
            guard.remove(&victim);
        }
    }
    guard.insert(
        registry_path.to_path_buf(),
        CachedRegistryEntries {
            mtime,
            len,
            entries,
        },
    );
}

fn default_registry_version() -> u32 {
    MCP_STDIO_REGISTRY_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct McpStdioRegistryFile {
    #[serde(default = "default_registry_version")]
    pub(super) version: u32,
    #[serde(default)]
    pub(super) entries: Vec<McpStdioRegisteredEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(super) enum PersistedMcpStdioRegistry {
    Versioned(McpStdioRegistryFile),
    LegacyList(Vec<McpStdioRegisteredEntry>),
}

pub(super) struct ResolvedLaunchSpec {
    pub(super) program: PathBuf,
    pub(super) shim: Option<PathBuf>,
    pub(super) args: Vec<String>,
}

pub(super) struct PreparedMcpRegistration {
    pub(super) tuple_sha256: String,
    pub(super) command: String,
    pub(super) program: String,
    pub(super) args: Vec<String>,
    pub(super) cwd: Option<String>,
    pub(super) env_keys: Vec<String>,
}

fn lock_registry_file() -> std::sync::MutexGuard<'static, ()> {
    lock_recover(&REGISTRY_FILE_LOCK)
}

pub(super) fn normalize_optional_cwd(cwd: Option<&str>) -> Option<String> {
    let trimmed = cwd.map(str::trim).filter(|s| !s.is_empty())?;
    let path = match std::fs::canonicalize(trimmed) {
        Ok(canon) => crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon),
        Err(_) => crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(Path::new(trimmed))
            .components()
            .collect::<PathBuf>(),
    };
    Some(path.to_string_lossy().into_owned())
}

pub(super) fn canonical_sorted_env(
    env: Option<&HashMap<String, String>>,
) -> BTreeMap<String, String> {
    let mut pairs: Vec<(&str, &str, &str)> = env
        .into_iter()
        .flat_map(|map| map.iter())
        .map(|(k, v)| (k.trim(), k.as_str(), v.as_str()))
        .collect();
    pairs.sort_unstable();
    let mut sorted = BTreeMap::new();
    for (trimmed, _, v) in pairs {
        sorted.insert(trimmed.to_string(), v.to_string());
    }
    sorted
}

fn update_length_prefixed(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

/// 计算 MCP 启动配置元组的规范化 SHA-256 指纹。
///
/// 安全不变量（STD-005）：除 `command`、`cwd`、`env` 外，必须同时绑定实际执行程序 `program`、
/// Windows `.cmd`/`.bat` 拆包前的规范化 `shim` 路径（若有）与拆包后的实际 `launch_args`（如首参 JS 脚本），
/// 防止替换 `.cmd` 内容或目标脚本后仍命中旧登记指纹。
pub(super) fn compute_mcp_tuple_sha256(
    command: &str,
    program: &str,
    shim: Option<&str>,
    launch_args: &[String],
    cwd: Option<&str>,
    sorted_env: &BTreeMap<String, String>,
) -> String {
    let mut hasher = Sha256::new();
    update_length_prefixed(&mut hasher, b"mcp-stdio-tuple-v2");
    update_length_prefixed(&mut hasher, command.as_bytes());
    update_length_prefixed(&mut hasher, program.as_bytes());
    match shim {
        Some(shim_path) => {
            hasher.update([1u8]);
            update_length_prefixed(&mut hasher, shim_path.as_bytes());
        }
        None => {
            hasher.update([0u8]);
        }
    }
    hasher.update((launch_args.len() as u64).to_le_bytes());
    for arg in launch_args {
        update_length_prefixed(&mut hasher, arg.as_bytes());
    }
    match cwd {
        Some(dir) => {
            hasher.update([1u8]);
            update_length_prefixed(&mut hasher, dir.as_bytes());
        }
        None => {
            hasher.update([0u8]);
        }
    }
    hasher.update((sorted_env.len() as u64).to_le_bytes());
    for (k, v) in sorted_env {
        update_length_prefixed(&mut hasher, k.as_bytes());
        update_length_prefixed(&mut hasher, v.as_bytes());
    }
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub(super) fn compute_resolved_launch_tuple_sha256(
    command: &str,
    spec: &ResolvedLaunchSpec,
    cwd: Option<&str>,
    sorted_env: &BTreeMap<String, String>,
) -> (String, String) {
    let program = canonical_program_string(&spec.program);
    let shim = spec.shim.as_deref().map(canonical_program_string);
    let tuple_sha256 = compute_mcp_tuple_sha256(
        command,
        &program,
        shim.as_deref(),
        &spec.args,
        cwd,
        sorted_env,
    );
    (program, tuple_sha256)
}

pub(super) fn resolve_launch_spec(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Result<ResolvedLaunchSpec, String> {
    let effective_cwd = cwd.map(Path::new).unwrap_or_else(|| Path::new("."));
    #[cfg(windows)]
    {
        let search_paths = build_windows_search_paths();
        let spec = resolve_windows_launch(command, args, search_paths.as_deref(), effective_cwd)?;
        Ok(ResolvedLaunchSpec {
            program: spec.program,
            shim: spec.shim,
            args: spec.args,
        })
    }
    #[cfg(not(windows))]
    {
        let canonical = resolve_unix_executable(command, effective_cwd)?;
        Ok(ResolvedLaunchSpec {
            program: canonical,
            shim: None,
            args: args.to_vec(),
        })
    }
}

fn canonical_program_string(program: &Path) -> String {
    crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(program)
        .to_string_lossy()
        .into_owned()
}

pub(super) fn load_registry_entries_locked(
    registry_path: &Path,
) -> Result<Vec<McpStdioRegisteredEntry>, String> {
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(registry_path, None)?;
    let meta = match std::fs::symlink_metadata(registry_path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                evict_registry_cache(registry_path);
                return Err(format!(
                    "MCP 登记表路径禁止使用符号链接或重解析点：{}",
                    registry_path.display()
                ));
            }
            meta
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_registry_cache(registry_path);
            return Ok(Vec::new());
        }
        Err(e) => {
            evict_registry_cache(registry_path);
            return Err(format!("MCP 登记表元数据读取失败：{e}"));
        }
    };

    let mtime = meta.modified().ok();
    let len = meta.len();
    if mtime.is_some() {
        let guard = lock_recover(registry_cache());
        if let Some(cached) = guard.get(registry_path) {
            if cached.mtime == mtime && cached.len == len {
                return Ok(cached.entries.clone());
            }
        }
    }

    let raw = match std::fs::read_to_string(registry_path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_registry_cache(registry_path);
            return Ok(Vec::new());
        }
        Err(e) => {
            evict_registry_cache(registry_path);
            return Err(format!("MCP 登记表读取失败：{e}"));
        }
    };
    if raw.trim().is_empty() {
        store_registry_cache(registry_path, mtime, len, Vec::new());
        return Ok(Vec::new());
    }
    let parsed: PersistedMcpStdioRegistry = serde_json::from_str(&raw).map_err(|e| {
        evict_registry_cache(registry_path);
        format!("MCP 登记表解析失败：{e}")
    })?;
    let entries = match parsed {
        PersistedMcpStdioRegistry::Versioned(file) => file.entries,
        PersistedMcpStdioRegistry::LegacyList(entries) => entries,
    };
    store_registry_cache(registry_path, mtime, len, entries.clone());
    Ok(entries)
}

fn save_registry_entries_locked(
    registry_path: &Path,
    entries: &[McpStdioRegisteredEntry],
) -> Result<(), String> {
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(registry_path, None)?;
    if let Some(parent) = registry_path.parent() {
        crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(parent, None)?;
        std::fs::create_dir_all(parent).ctx_sep_fmt(
            format_args!("MCP 登记表目录创建失败（{}）", parent.display()),
            "：",
        )?;
    }
    crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(registry_path, None)?;
    if let Ok(meta) = std::fs::symlink_metadata(registry_path) {
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            evict_registry_cache(registry_path);
            return Err(format!(
                "MCP 登记表路径禁止使用符号链接或重解析点：{}",
                registry_path.display()
            ));
        }
    }
    let payload = McpStdioRegistryFile {
        version: MCP_STDIO_REGISTRY_VERSION,
        entries: entries.to_vec(),
    };
    let mut serialized =
        serde_json::to_string_pretty(&payload).ctx_sep("MCP 登记表序列化失败", "：")?;
    serialized.push('\n');
    crate::commands::fs::write_atomic_physical_bytes(registry_path, serialized.as_bytes())?;
    match std::fs::symlink_metadata(registry_path) {
        Ok(meta) => {
            store_registry_cache(
                registry_path,
                meta.modified().ok(),
                meta.len(),
                entries.to_vec(),
            );
        }
        Err(_) => {
            evict_registry_cache(registry_path);
        }
    }
    Ok(())
}

pub(super) fn list_registered_mcp_stdio(
    registry_path: &Path,
) -> Result<Vec<McpStdioRegisteredEntry>, String> {
    let _guard = lock_registry_file();
    load_registry_entries_locked(registry_path)
}

pub(super) fn is_tuple_registered(
    registry_path: &Path,
    tuple_sha256: &str,
) -> Result<bool, String> {
    let _guard = lock_registry_file();
    let entries = load_registry_entries_locked(registry_path)?;
    Ok(entries
        .iter()
        .any(|entry| entry.tuple_sha256 == tuple_sha256))
}

fn upsert_registry_entry(
    registry_path: &Path,
    entry: McpStdioRegisteredEntry,
) -> Result<McpStdioRegisteredEntry, String> {
    let _guard = lock_registry_file();
    let mut entries = load_registry_entries_locked(registry_path)?;
    entries.retain(|existing| existing.tuple_sha256 != entry.tuple_sha256);
    entries.push(entry.clone());
    save_registry_entries_locked(registry_path, &entries)?;
    Ok(entry)
}

fn prepare_mcp_registration(
    options: &McpStdioSpawnOptions,
) -> Result<PreparedMcpRegistration, String> {
    let args = options.args.clone().unwrap_or_default();
    let (command, raw_cwd) =
        validate_spawn_inputs(&options.command, &args, options.cwd.as_deref())?;
    if let Some(env) = options.env.as_ref() {
        validate_spawn_env(env)?;
    }

    check_resolved_program_gate(Path::new(command))?;
    if let Some(dir) = raw_cwd {
        check_resolved_program_gate(Path::new(dir))?;
        if let Ok(canon_dir) = std::fs::canonicalize(dir) {
            check_resolved_program_gate(&canon_dir)?;
        }
    }

    let normalized_cwd = normalize_optional_cwd(raw_cwd);
    let cwd = normalized_cwd.as_deref();
    let launch_spec = resolve_launch_spec(command, &args, cwd)?;
    check_resolved_program_gate(&launch_spec.program)?;
    #[cfg(windows)]
    if let Some(shim_path) = launch_spec.shim.as_deref() {
        check_resolved_program_gate(shim_path)?;
    }

    let sorted_env = canonical_sorted_env(options.env.as_ref());
    let env_keys: Vec<String> = sorted_env.keys().cloned().collect();
    let (program, tuple_sha256) =
        compute_resolved_launch_tuple_sha256(command, &launch_spec, cwd, &sorted_env);

    Ok(PreparedMcpRegistration {
        tuple_sha256,
        command: command.to_string(),
        program,
        args,
        cwd: normalized_cwd,
        env_keys,
    })
}

pub(super) fn format_register_dialog_message(prepared: &PreparedMcpRegistration) -> String {
    let args_display = if prepared.args.is_empty() {
        "(无)".to_string()
    } else {
        prepared.args.join(" ")
    };
    let cwd_display = prepared.cwd.as_deref().unwrap_or("(默认)");
    let env_display = if prepared.env_keys.is_empty() {
        "(无)".to_string()
    } else {
        prepared.env_keys.join(", ")
    };
    let short_hash = prepared
        .tuple_sha256
        .get(..12)
        .unwrap_or(&prepared.tuple_sha256);
    format!(
        "即将授权并登记外部 MCP 本地子进程：\n\n\
        命令：{}\n\
        解析程序：{}\n\
        参数：{args_display}\n\
        工作目录：{cwd_display}\n\
        环境变量键：{env_display}\n\
        指纹：{short_hash}...\n\n\
        仅当您信任该 MCP 服务配置时点击确定。",
        prepared.command, prepared.program
    )
}

pub(super) type ConfirmRegisterFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>>;
pub(super) type ConfirmRegisterFn<'a> =
    dyn FnMut(&PreparedMcpRegistration) -> ConfirmRegisterFuture<'a> + Send + 'a;

pub(super) async fn register_mcp_stdio_with_confirm(
    registry_path: &Path,
    options: McpStdioSpawnOptions,
    confirm: &mut ConfirmRegisterFn<'_>,
) -> Result<McpStdioRegisteredEntry, String> {
    let prepared =
        crate::panic_guard::run_guarded_blocking("mcp_stdio_register_prepare", move || {
            prepare_mcp_registration(&options)
        })
        .await?;
    if !confirm(&prepared).await {
        return Err("MCP_STDIO_REGISTER_DECLINED: 用户取消了 MCP 子进程登记授权".to_string());
    }
    let entry = McpStdioRegisteredEntry {
        tuple_sha256: prepared.tuple_sha256,
        command: prepared.command,
        program: prepared.program,
        args: prepared.args,
        cwd: prepared.cwd,
        env_keys: prepared.env_keys,
        registered_at: chrono::Utc::now().to_rfc3339(),
    };
    let registry_path_owned = registry_path.to_path_buf();
    crate::panic_guard::run_guarded_blocking("mcp_stdio_register_upsert", move || {
        upsert_registry_entry(&registry_path_owned, entry)
    })
    .await
}

struct OptionsUnregisterMatcher {
    exact_sha256: Option<String>,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env_keys: Vec<String>,
}

fn build_options_unregister_matcher(
    options: McpStdioSpawnOptions,
) -> Result<OptionsUnregisterMatcher, String> {
    let args = options.args.unwrap_or_default();
    let (command, raw_cwd) =
        validate_spawn_inputs(&options.command, &args, options.cwd.as_deref())?;
    if let Some(env) = options.env.as_ref() {
        validate_spawn_env(env)?;
    }
    let normalized_cwd = normalize_optional_cwd(raw_cwd);
    let cwd = normalized_cwd.as_deref();
    let sorted_env = canonical_sorted_env(options.env.as_ref());
    let env_keys: Vec<String> = sorted_env.keys().cloned().collect();
    let exact_sha256 = resolve_launch_spec(command, &args, cwd)
        .ok()
        .map(|spec| compute_resolved_launch_tuple_sha256(command, &spec, cwd, &sorted_env).1);
    Ok(OptionsUnregisterMatcher {
        exact_sha256,
        command: command.to_string(),
        args,
        cwd: normalized_cwd,
        env_keys,
    })
}

pub(super) fn unregister_mcp_stdio_in_registry(
    registry_path: &Path,
    tuple_sha256: Option<String>,
    options: Option<McpStdioSpawnOptions>,
) -> Result<bool, String> {
    let clean_hash = tuple_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let options_matcher = options.map(build_options_unregister_matcher).transpose()?;
    if clean_hash.is_none() && options_matcher.is_none() {
        return Err("MCP 注销失败：请提供 tupleSha256 或 options".to_string());
    }

    let _guard = lock_registry_file();
    let entries = load_registry_entries_locked(registry_path)?;
    if entries.is_empty() {
        return Ok(false);
    }

    let before_len = entries.len();
    let remaining: Vec<McpStdioRegisteredEntry> = entries
        .into_iter()
        .filter(|entry| {
            let hash_match = clean_hash
                .as_ref()
                .is_some_and(|target_hash| entry.tuple_sha256 == *target_hash);
            let options_match = options_matcher.as_ref().is_some_and(|matcher| {
                if let Some(ref exact_hash) = matcher.exact_sha256 {
                    entry.tuple_sha256 == *exact_hash
                } else {
                    entry.command == matcher.command
                        && entry.args == matcher.args
                        && entry.cwd == matcher.cwd
                        && entry.env_keys == matcher.env_keys
                }
            });
            !(hash_match || options_match)
        })
        .collect();

    if remaining.len() == before_len {
        return Ok(false);
    }
    save_registry_entries_locked(registry_path, &remaining)?;
    Ok(true)
}

const SAFE_INHERITED_ENV_VARS: &[&str] = &[
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "HOMEDRIVE",
    "HOMEPATH",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "SYSTEMDRIVE",
];

fn is_safe_inherited_env_key(key: &str) -> bool {
    SAFE_INHERITED_ENV_VARS
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(key))
}

pub(super) fn collect_safe_inherited_env_from(
    vars: impl Iterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    vars.filter(|(k, _)| is_safe_inherited_env_key(k.trim()))
        .collect()
}

pub(super) fn mcp_stdio_registry_path_from(
    dir: tauri::Result<std::path::PathBuf>,
) -> Result<std::path::PathBuf, String> {
    let base = dir.ctx("无法解析 app_config_dir")?;
    Ok(base
        .join(MCP_STDIO_INTERNAL_DIR)
        .join(MCP_STDIO_REGISTRY_FILE))
}

pub(super) async fn mcp_stdio_register_inner(
    app_config_dir: tauri::Result<std::path::PathBuf>,
    options: McpStdioSpawnOptions,
    confirm: &mut ConfirmRegisterFn<'_>,
) -> Result<McpStdioRegisteredEntry, String> {
    crate::app_lock::require_unlocked_async().await?;
    let registry_path = mcp_stdio_registry_path_from(app_config_dir)?;
    register_mcp_stdio_with_confirm(&registry_path, options, confirm).await
}

pub(super) async fn mcp_stdio_unregister_inner(
    app_config_dir: tauri::Result<std::path::PathBuf>,
    tuple_sha256: Option<String>,
    options: Option<McpStdioSpawnOptions>,
) -> Result<bool, String> {
    crate::app_lock::require_unlocked_async().await?;
    let registry_path = mcp_stdio_registry_path_from(app_config_dir)?;
    crate::panic_guard::run_guarded_blocking("mcp_stdio_unregister", move || {
        unregister_mcp_stdio_in_registry(&registry_path, tuple_sha256, options)
    })
    .await
}

pub(super) async fn mcp_stdio_list_registered_inner(
    app_config_dir: tauri::Result<std::path::PathBuf>,
) -> Result<Vec<McpStdioRegisteredEntry>, String> {
    crate::app_lock::require_unlocked_async().await?;
    let registry_path = mcp_stdio_registry_path_from(app_config_dir)?;
    crate::panic_guard::run_guarded_blocking("mcp_stdio_list_registered", move || {
        list_registered_mcp_stdio(&registry_path)
    })
    .await
}

#[cfg(test)]
#[path = "mcp_stdio_registry_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mcp_stdio_registry_w3b_tests.rs"]
mod w3b_tests;
