use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[cfg(not(windows))]
use std::process::{Command, Stdio};
#[cfg(not(windows))]
use std::time::Duration;

const MAX_CLI_MODEL_LEN: usize = 128;

/// AUD-S05: Strict model identifier validation before passing `--model <value>` to external CLIs.
/// Rejects leading `-` (CLI flag injection), whitespace, control characters, and shell/batch metacharacters.
pub(crate) fn validate_cli_model_name(model: &str) -> Result<Option<String>, String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_CLI_MODEL_LEN {
        return Err(format!(
            "Invalid CLI model name: exceeds {MAX_CLI_MODEL_LEN} characters"
        ));
    }
    if trimmed.starts_with('-') {
        return Err(
            "Invalid CLI model name: must not start with '-' (option injection rejected)"
                .to_string(),
        );
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
    {
        return Err(
            "Invalid CLI model name: contains unsupported or unsafe characters".to_string(),
        );
    }
    Ok(Some(trimmed.to_string()))
}

#[cfg(windows)]
fn is_forbidden_windows_cli_shell(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if super::mcp_stdio_windows::is_forbidden_windows_shell(&raw) {
        return true;
    }
    let clean = super::mcp_stdio_windows::normalized_windows_leaf_name(&raw);
    matches!(
        clean.as_str(),
        "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
            | "wscript"
            | "wscript.exe"
            | "cscript"
            | "cscript.exe"
            | "mshta"
            | "mshta.exe"
    )
}

const DANGEROUS_SCRIPT_SHIM_EXTENSIONS: [&str; 6] = [".ps1", ".vbs", ".js", ".jse", ".wsf", ".hta"];

fn normalized_cli_leaf_name(path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        let _ = path.file_name()?;
        let raw = path.to_string_lossy();
        let trimmed = raw.trim().trim_matches(|c| c == '"' || c == '\'');
        let clean = super::mcp_stdio_windows::normalized_windows_leaf_name(trimmed);
        let clean = clean
            .trim_matches(|c| c == '"' || c == '\'')
            .trim_end_matches(['.', ' '])
            .to_ascii_lowercase();
        (!clean.is_empty()).then_some(clean)
    }
    #[cfg(not(windows))]
    {
        let clean = path
            .file_name()
            .and_then(|name| name.to_str())?
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim_end_matches(|c: char| c.is_ascii_whitespace() || c == '.')
            .to_ascii_lowercase();
        (!clean.is_empty()).then_some(clean)
    }
}

fn dangerous_script_shim_extension(path: &Path) -> Option<&'static str> {
    let leaf = normalized_cli_leaf_name(path)?;
    DANGEROUS_SCRIPT_SHIM_EXTENSIONS
        .into_iter()
        .find(|ext| leaf.ends_with(ext))
}

/// 判断路径末段是否为 PowerShell `.ps1` 脚本（跨平台生效，防止直接执行或符号链接绕过）。
#[cfg(all(test, unix))]
fn is_powershell_script_path(path: &Path) -> bool {
    dangerous_script_shim_extension(path) == Some(".ps1")
}

fn strip_verbatim_for_cmp(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(path)
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn normalized_path_components(path: &Path) -> Vec<String> {
    let clean = strip_verbatim_for_cmp(path);
    clean
        .components()
        .filter_map(|comp| match comp {
            std::path::Component::CurDir => None,
            other => {
                let s = other.as_os_str().to_string_lossy();
                if cfg!(windows) {
                    Some(s.to_ascii_lowercase())
                } else {
                    Some(s.into_owned())
                }
            }
        })
        .collect()
}

fn path_is_inside_dir(candidate: &Path, dir: &Path) -> bool {
    if !candidate.is_absolute() || !dir.is_absolute() {
        return false;
    }
    let cand_parts = normalized_path_components(candidate);
    let dir_parts = normalized_path_components(dir);
    if dir_parts.is_empty() || cand_parts.len() < dir_parts.len() {
        return false;
    }
    cand_parts[..dir_parts.len()] == dir_parts[..]
}

fn path_or_canonical_inside_dir(path: &Path, canonical: Option<&Path>, dir: &Path) -> bool {
    let dir_canon = std::fs::canonicalize(dir).ok();
    let check_dir = |target_dir: &Path| {
        path_is_inside_dir(path, target_dir)
            || canonical.is_some_and(|c| path_is_inside_dir(c, target_dir))
    };
    check_dir(dir) || dir_canon.as_deref().is_some_and(check_dir)
}

fn is_path_in_temp_dir(path: &Path) -> bool {
    let temp = std::env::temp_dir();
    let temp_canon = std::fs::canonicalize(&temp).ok();
    path_is_inside_dir(path, &temp)
        || temp_canon
            .as_deref()
            .is_some_and(|t| path_is_inside_dir(path, t))
}

fn reject_dangerous_script_shims(path: &Path, canonical: Option<&Path>) -> Result<(), String> {
    if let Some(ext) = dangerous_script_shim_extension(path) {
        if ext == ".ps1" {
            return Err(format!(
                "Refusing to execute PowerShell script CLI directly: '{}'",
                path.display()
            ));
        }
        return Err(format!(
            "安全拒绝: refusing to execute dangerous script shim CLI ({ext}): '{}'",
            path.display()
        ));
    }
    if let Some(canon) = canonical {
        if let Some(ext) = dangerous_script_shim_extension(canon) {
            if ext == ".ps1" {
                return Err(format!(
                    "Refusing to execute CLI resolving to PowerShell script: '{}' -> '{}'",
                    path.display(),
                    canon.display()
                ));
            }
            return Err(format!(
                "安全拒绝: refusing to execute CLI resolving to dangerous script shim ({ext}): '{}' -> '{}'",
                path.display(),
                canon.display()
            ));
        }
    }
    Ok(())
}

fn resolve_canonical_and_reject_dangling(path: &Path) -> Result<Option<PathBuf>, String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            let canon = std::fs::canonicalize(path).map_err(|_| {
                format!(
                    "安全拒绝: refusing to execute dangling symlink CLI: '{}'",
                    path.display()
                )
            })?;
            if std::fs::metadata(path).is_err() {
                return Err(format!(
                    "安全拒绝: refusing to execute dangling symlink CLI: '{}'",
                    path.display()
                ));
            }
            return Ok(Some(canon));
        }
    }
    Ok(std::fs::canonicalize(path).ok())
}

fn validate_resolved_cli_binary_with_policy(
    path: &Path,
    cwd: Option<&Path>,
    check_explicit_cwd: bool,
    reject_direct_temp_dir: bool,
) -> Result<Option<PathBuf>, String> {
    let canonical = resolve_canonical_and_reject_dangling(path)?;
    reject_dangerous_script_shims(path, canonical.as_deref())?;

    if let Ok(proc_cwd) = std::env::current_dir() {
        if path_or_canonical_inside_dir(path, canonical.as_deref(), &proc_cwd) {
            return Err(format!(
                "安全拒绝: refusing to execute CLI binary inside current working directory: '{}'",
                path.display()
            ));
        }
    }
    if check_explicit_cwd {
        if let Some(explicit_cwd) = cwd {
            if path_or_canonical_inside_dir(path, canonical.as_deref(), explicit_cwd) {
                return Err(format!(
                    "安全拒绝: refusing to execute CLI binary inside working directory: '{}'",
                    path.display()
                ));
            }
        }
    }
    if reject_direct_temp_dir {
        if is_path_in_temp_dir(path) || canonical.as_deref().is_some_and(is_path_in_temp_dir) {
            return Err(format!(
                "安全拒绝: refusing to execute CLI binary located in temporary directory: '{}'",
                path.display()
            ));
        }
    } else if !is_path_in_temp_dir(path) && canonical.as_deref().is_some_and(is_path_in_temp_dir) {
        return Err(format!(
            "安全拒绝: refusing to execute CLI symlink escaping into temporary directory: '{}'",
            path.display()
        ));
    }

    Ok(canonical)
}

/// G-24: 外部 CLI 可执行文件解析安全校验：
/// 1. 拒绝 `.ps1` / `.vbs` / `.js` / `.jse` / `.wsf` / `.hta` 等危险脚本垫片（含符号链接目标）；
/// 2. 拒绝悬空符号链接与逃逸/落于系统临时目录（`std::env::temp_dir()`）的可执行文件；
/// 3. 拒绝落于当前工作目录或指定项目工作目录内的同名二进制（防止恶意仓库实施 CWD PATH 劫持）。
pub(crate) fn validate_resolved_cli_binary(path: &Path, cwd: Option<&Path>) -> Result<(), String> {
    validate_resolved_cli_binary_with_policy(path, cwd, true, true).map(|_| ())
}

/// AUD-S05 / G-24: Build a `tokio::process::Command` for spawning external CLIs safely.
/// Rejects dangerous script shims (`.ps1`/`.vbs`/`.js`/`.jse`/`.wsf`/`.hta`), dangling symlinks,
/// CWD hijacks, and temp-dir symlink escapes across all platforms. On Windows, also rejects
/// forbidden shells/script hosts and unwraps npm `.cmd`/`.bat` shims directly to `node.exe <script.js>`
/// (falling back to strict batch metacharacter rejection if non-npm).
pub(crate) fn build_safe_cli_command(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    // 生产构建强制校验显式 cwd 与临时目录直接执行拦截（防止项目目录/temp 劫持）；单测中保留既有 temp workspace
    // 夹具兼容，但始终拦截危险脚本垫片、悬空符号链接、进程 CWD 劫持与符号链接逃逸至临时目录。
    let canonical_program =
        validate_resolved_cli_binary_with_policy(program, cwd, !cfg!(test), !cfg!(test))?;

    #[cfg(not(windows))]
    let _ = &canonical_program;

    #[cfg(windows)]
    {
        if is_forbidden_windows_cli_shell(program) {
            return Err(format!(
                "Refusing to execute forbidden Windows shell/script host CLI directly: '{}'",
                program.display()
            ));
        }
        if let Some(canon) = canonical_program.as_deref() {
            if is_forbidden_windows_cli_shell(canon) {
                return Err(format!(
                    "Refusing to execute CLI resolving to forbidden Windows shell/script host: '{}' -> '{}'",
                    program.display(),
                    canon.display()
                ));
            }
        }

        let effective_batch_path: Option<&Path> =
            if super::mcp_stdio_windows::is_batch_extension(program) {
                Some(program)
            } else {
                canonical_program
                    .as_deref()
                    .filter(|canon| super::mcp_stdio_windows::is_batch_extension(canon))
            };
        if let Some(batch_path) = effective_batch_path {
            let search_paths = super::mcp_stdio_windows::build_windows_search_paths();
            let effective_cwd = cwd.unwrap_or_else(|| Path::new("."));
            if let Some(unpacked) = super::mcp_stdio_windows::try_unpack_windows_npm_shim(
                batch_path,
                args,
                search_paths.as_deref(),
                effective_cwd,
            ) {
                let mut cmd = tokio::process::Command::new(&unpacked.program);
                cmd.args(&unpacked.args);
                return Ok(cmd);
            }
            super::mcp_stdio_windows::reject_windows_batch_metachars(
                &program.to_string_lossy(),
                "CLI 批处理路径",
            )?;
            if batch_path != program {
                let batch_clean =
                    crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(batch_path);
                super::mcp_stdio_windows::reject_windows_batch_metachars(
                    &batch_clean.to_string_lossy(),
                    "CLI 规范批处理路径",
                )?;
            }
            for (idx, arg) in args.iter().enumerate() {
                super::mcp_stdio_windows::reject_windows_batch_metachars(
                    arg,
                    &format!("CLI 第 {} 个参数", idx + 1),
                )?;
            }
        }
    }
    #[cfg(not(windows))]
    let _ = cwd;

    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args);
    Ok(cmd)
}

#[cfg(not(windows))]
const LOGIN_SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(not(windows))]
const PATH_MARKER: char = '\x1e';

static RESOLVED_COMMANDS: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();

#[cfg(not(windows))]
static RESOLVED_SHELL_PATH: OnceLock<Mutex<Option<String>>> = OnceLock::new();

#[cfg(not(windows))]
const MAX_LOGIN_SHELL_STDOUT_BYTES: usize = 64 * 1024;

#[cfg(not(windows))]
pub(crate) async fn child_path_env() -> Option<String> {
    let shell_path = tokio::task::spawn_blocking(|| {
        let cache = RESOLVED_SHELL_PATH.get_or_init(|| Mutex::new(None));
        if let Some(cached) = cache.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Some(cached);
        }
        // RS-08：仅缓存成功结果，防止瞬态超时被永久固化为 None。
        let resolved = login_shell_path(LOGIN_SHELL_PATH_TIMEOUT);
        if let Some(ref path) = resolved {
            *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some(path.clone());
        }
        resolved
    })
    .await
    .ok()
    .flatten()?;
    Some(merge_child_path_env(
        &shell_path,
        std::env::var("PATH").ok().as_deref(),
    ))
}

#[cfg(windows)]
pub(crate) async fn child_path_env() -> Option<String> {
    None
}

#[cfg(not(windows))]
fn merge_child_path_env(shell_path: &str, inherited_path: Option<&str>) -> String {
    match inherited_path {
        Some(current) if !current.is_empty() => format!("{shell_path}:{current}"),
        _ => shell_path.to_string(),
    }
}

pub(crate) async fn find_cli_command(
    command: &str,
    windows_candidates: &[&str],
) -> Result<PathBuf, String> {
    if let Some(path) = cached_command(command) {
        return Ok(path);
    }

    let command = command.to_string();
    let cache_key = command.clone();
    let windows_candidates = windows_candidates
        .iter()
        .map(|candidate| (*candidate).to_string())
        .collect::<Vec<_>>();
    let path = crate::panic_guard::run_guarded_blocking("cli_resolver_find_command", move || {
        find_cli_command_uncached(&command, &windows_candidates)
    })
    .await?;

    cache_command(cache_key, path.clone());
    Ok(path)
}

fn command_cache() -> &'static Mutex<HashMap<String, PathBuf>> {
    RESOLVED_COMMANDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_command(command: &str) -> Option<PathBuf> {
    let mut cache = command_cache().lock().ok()?;
    let path = cache.get(command)?.clone();
    if path.exists() {
        Some(path)
    } else {
        cache.remove(command);
        None
    }
}

fn cache_command(command: String, path: PathBuf) {
    if let Ok(mut cache) = command_cache().lock() {
        cache.insert(command, path);
    }
}

fn find_cli_command_uncached(
    command: &str,
    windows_candidates: &[String],
) -> Result<PathBuf, String> {
    let proc_cwd = std::env::current_dir().ok();
    find_cli_command_uncached_with_policy(
        command,
        windows_candidates,
        proc_cwd.as_deref(),
        !cfg!(test),
    )
}

fn filter_path_entries_excluding_cwd(
    raw_path: Option<&std::ffi::OsStr>,
    cwd: Option<&Path>,
) -> Option<std::ffi::OsString> {
    let raw = raw_path?;
    let filtered: Vec<PathBuf> = std::env::split_paths(raw)
        .filter(|dir| {
            let trimmed = dir.to_string_lossy();
            if trimmed.trim().is_empty() || trimmed.trim() == "." {
                return false;
            }
            if let Some(work_dir) = cwd {
                if path_or_canonical_inside_dir(
                    dir,
                    std::fs::canonicalize(dir).ok().as_deref(),
                    work_dir,
                ) {
                    return false;
                }
            }
            true
        })
        .collect();
    if filtered.is_empty() {
        None
    } else {
        std::env::join_paths(filtered).ok()
    }
}

fn find_cli_command_uncached_with_policy(
    command: &str,
    windows_candidates: &[String],
    cwd: Option<&Path>,
    reject_direct_temp_dir: bool,
) -> Result<PathBuf, String> {
    let mut last_rejection: Option<String> = None;
    let mut try_validate = |path: PathBuf| -> Option<PathBuf> {
        let validation = if reject_direct_temp_dir {
            validate_resolved_cli_binary(&path, cwd)
        } else {
            validate_resolved_cli_binary_with_policy(&path, cwd, true, false).map(|_| ())
        };
        match validation {
            Ok(()) => Some(path),
            Err(err) => {
                log::warn!(
                    "[cli_resolver] rejected unsafe resolved CLI '{}': {err}",
                    path.display()
                );
                last_rejection = Some(err);
                None
            }
        }
    };

    #[cfg(not(windows))]
    let _ = windows_candidates;
    #[cfg(windows)]
    {
        let filtered_path =
            filter_path_entries_excluding_cwd(std::env::var_os("PATH").as_deref(), cwd);
        for candidate in windows_candidates
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(command))
        {
            if let Ok(path) = which::which(candidate) {
                if let Some(valid) = try_validate(path) {
                    return Ok(valid);
                }
            }
            if let Some(ref safe_path) = filtered_path {
                for dir in std::env::split_paths(safe_path) {
                    let probe = dir.join(candidate);
                    if probe.is_file() {
                        if let Some(valid) = try_validate(probe) {
                            return Ok(valid);
                        }
                    }
                }
            }
        }
        if let Some(path) = find_windows_cli_command(command, windows_candidates) {
            if let Some(valid) = try_validate(path) {
                return Ok(valid);
            }
        }
        if let Some(err) = last_rejection {
            return Err(err);
        }
        Err(format!("`{command}` not found on PATH"))
    }

    #[cfg(not(windows))]
    {
        if let Ok(path) = which::which(command) {
            if let Some(valid) = try_validate(path) {
                return Ok(valid);
            }
        }
        if let Some(safe_path) =
            filter_path_entries_excluding_cwd(std::env::var_os("PATH").as_deref(), cwd)
        {
            if let Ok(path) = which::which_in(command, Some(&safe_path), "/nonexistent-cli-cwd") {
                if let Some(valid) = try_validate(path) {
                    return Ok(valid);
                }
            }
        }

        if let Some(full_path) = login_shell_path(LOGIN_SHELL_PATH_TIMEOUT) {
            let safe_login_path =
                filter_path_entries_excluding_cwd(Some(std::ffi::OsStr::new(&full_path)), cwd);
            if let Some(ref p) = safe_login_path {
                if let Ok(path) = which::which_in(command, Some(p), "/nonexistent-cli-cwd") {
                    if let Some(valid) = try_validate(path) {
                        return Ok(valid);
                    }
                }
            }
        }

        if let Some(err) = last_rejection {
            return Err(err);
        }
        Err(format!("`{command}` not found on PATH"))
    }
}

#[cfg(windows)]
fn find_windows_cli_command(command: &str, windows_candidates: &[String]) -> Option<PathBuf> {
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let user_profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
    find_windows_cli_command_with_env(
        command,
        windows_candidates,
        app_data.as_deref(),
        user_profile.as_deref(),
    )
}

#[cfg(windows)]
fn find_windows_cli_command_with_env(
    _command: &str,
    windows_candidates: &[String],
    app_data: Option<&Path>,
    user_profile: Option<&Path>,
) -> Option<PathBuf> {
    let npm_dir = windows_user_npm_bin_dir(app_data, user_profile)?;
    for candidate in windows_candidates {
        // AUD-S05 / G-24: Never fall back to dangerous script shims (.ps1/.vbs/.js/.jse/.wsf/.hta).
        if dangerous_script_shim_extension(Path::new(candidate)).is_some() {
            continue;
        }
        let path = npm_dir.join(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(windows)]
fn windows_user_npm_bin_dir(
    app_data: Option<&Path>,
    user_profile: Option<&Path>,
) -> Option<PathBuf> {
    app_data
        .map(|path| path.join("npm"))
        .or_else(|| user_profile.map(|path| path.join("AppData").join("Roaming").join("npm")))
        .filter(|path| path.is_dir())
}

#[cfg(not(windows))]
fn login_shell_path(timeout: Duration) -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
    let shell_name = PathBuf::from(&shell)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let shell_args = if matches!(shell_name.as_str(), "sh" | "dash" | "ash") {
        vec!["-ic", r#"printf '\036PATH=%s\036\n' "$PATH""#]
    } else {
        vec!["-ilc", r#"printf '\036PATH=%s\036\n' "$PATH""#]
    };
    let mut child = Command::new(&shell)
        .args(shell_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    // RS-08：并发有界排空 stdout，避免交互式 shell profile 输出 >64 KiB 填满管道导致死锁。
    let stdout_pipe = child.stdout.take()?;
    let reader_handle = std::thread::spawn(move || {
        use std::io::Read;
        let mut reader = stdout_pipe;
        let mut captured = Vec::with_capacity(4096);
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if captured.len() < MAX_LOGIN_SHELL_STDOUT_BYTES {
                        let remain = MAX_LOGIN_SHELL_STDOUT_BYTES - captured.len();
                        captured.extend_from_slice(&buf[..n.min(remain)]);
                    }
                }
                Err(_) => break,
            }
        }
        captured
    });

    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let raw = reader_handle.join().ok()?;
                let stdout = String::from_utf8_lossy(&raw);
                return parse_shell_path_output(&stdout);
            }
            Ok(None) if start.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader_handle.join();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader_handle.join();
                return None;
            }
        }
    }
}

#[cfg(not(windows))]
fn parse_shell_path_output(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix(PATH_MARKER) {
            if let Some(val) = rest.strip_suffix(PATH_MARKER) {
                if let Some(path) = val.strip_prefix("PATH=") {
                    if !path.is_empty() {
                        return Some(path.to_string());
                    }
                }
            }
        }
    }
    None
}

#[cfg(all(test, not(windows)))]
#[path = "cli_resolver_unix_inline_tests.rs"]
mod tests;

#[cfg(all(test, windows))]
#[path = "cli_resolver_win_inline_tests.rs"]
mod windows_tests;

#[cfg(test)]
#[path = "cli_resolver_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "cli_resolver_w3c5_tests.rs"]
mod w3c5_tests;
