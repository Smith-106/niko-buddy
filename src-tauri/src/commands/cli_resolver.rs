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

/// 判断路径末段是否为 PowerShell `.ps1` 脚本（跨平台生效，防止直接执行或符号链接绕过）。
fn is_powershell_script_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        super::mcp_stdio_windows::normalized_windows_leaf_name(&path.to_string_lossy())
            .ends_with(".ps1")
    }
    #[cfg(not(windows))]
    {
        path.file_name()
            .and_then(|name| name.to_str())
            .map(|name| {
                name.trim()
                    .trim_matches(|c| c == '"' || c == '\'')
                    .trim_end_matches(|c: char| c.is_ascii_whitespace() || c == '.')
                    .to_ascii_lowercase()
                    .ends_with(".ps1")
            })
            .unwrap_or(false)
    }
}

/// AUD-S05: Build a `tokio::process::Command` for spawning external CLIs safely.
/// Rejects `.ps1` scripts (including after canonicalization against symlink bypasses) across all
/// platforms. On Windows, also rejects forbidden shells/script hosts and unwraps npm `.cmd`/`.bat`
/// shims directly to `node.exe <script.js>` (falling back to strict batch metacharacter rejection
/// if non-npm).
pub(crate) fn build_safe_cli_command(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    if is_powershell_script_path(program) {
        return Err(format!(
            "Refusing to execute PowerShell script CLI directly: '{}'",
            program.display()
        ));
    }
    let canonical_program = std::fs::canonicalize(program).ok();
    if let Some(canon) = canonical_program.as_deref() {
        if is_powershell_script_path(canon) {
            return Err(format!(
                "Refusing to execute CLI resolving to PowerShell script: '{}' -> '{}'",
                program.display(),
                canon.display()
            ));
        }
    }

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
static RESOLVED_SHELL_PATH: OnceLock<Option<String>> = OnceLock::new();

#[cfg(not(windows))]
pub(crate) async fn child_path_env() -> Option<String> {
    let shell_path = tokio::task::spawn_blocking(|| {
        RESOLVED_SHELL_PATH
            .get_or_init(|| login_shell_path(LOGIN_SHELL_PATH_TIMEOUT))
            .clone()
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
    #[cfg(not(windows))]
    let _ = windows_candidates;
    #[cfg(windows)]
    {
        for candidate in windows_candidates
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(command))
        {
            if let Ok(path) = which::which(candidate) {
                return Ok(path);
            }
        }
        if let Some(path) = find_windows_cli_command(command, windows_candidates) {
            return Ok(path);
        }
        Err(format!("`{command}` not found on PATH"))
    }

    #[cfg(not(windows))]
    {
        if let Ok(path) = which::which(command) {
            return Ok(path);
        }

        if let Some(full_path) = login_shell_path(LOGIN_SHELL_PATH_TIMEOUT) {
            if let Ok(path) = which::which_in(command, Some(&full_path), ".") {
                return Ok(path);
            }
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
        // AUD-S05: Never fall back to `.ps1` PowerShell shims.
        if candidate.to_ascii_lowercase().ends_with(".ps1") {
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

    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let output = child.wait_with_output().ok()?;
                let stdout = String::from_utf8_lossy(&output.stdout);
                return parse_shell_path_output(&stdout);
            }
            Ok(None) if start.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(_) => return None,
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
mod tests {
    use super::{
        build_safe_cli_command, cache_command, cached_command, child_path_env, find_cli_command,
        merge_child_path_env, parse_shell_path_output, validate_cli_model_name, MAX_CLI_MODEL_LEN,
    };
    use std::path::PathBuf;

    #[test]
    fn parse_shell_path_output_ignores_banners() {
        let output = "Welcome\n\x1ePATH=/opt/homebrew/bin:/usr/bin\x1e\nGoodbye\n";
        assert_eq!(
            parse_shell_path_output(output).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
    }

    #[test]
    fn parse_shell_path_output_rejects_missing_or_empty_markers() {
        assert_eq!(parse_shell_path_output("PATH=/usr/bin"), None);
        assert_eq!(parse_shell_path_output("\x1ePATH=\x1e"), None);
        assert_eq!(parse_shell_path_output("\x1eOTHER=/usr/bin\x1e"), None);
    }

    #[test]
    fn merge_child_path_env_prepends_shell_path_when_inherited_path_exists() {
        assert_eq!(
            merge_child_path_env("/opt/homebrew/bin:/usr/local/bin", Some("/usr/bin:/bin")),
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        );
    }

    #[test]
    fn merge_child_path_env_uses_shell_path_when_inherited_path_is_empty() {
        assert_eq!(
            merge_child_path_env("/opt/homebrew/bin", Some("")),
            "/opt/homebrew/bin"
        );
        assert_eq!(
            merge_child_path_env("/opt/homebrew/bin", None),
            "/opt/homebrew/bin"
        );
    }

    #[test]
    fn w3c2_validate_cli_model_name_and_build_safe_cli_command_unix() {
        assert_eq!(validate_cli_model_name("  ").unwrap(), None);
        assert_eq!(
            validate_cli_model_name("claude-sonnet-4-5:latest").unwrap(),
            Some("claude-sonnet-4-5:latest".to_string())
        );
        let too_long = "a".repeat(MAX_CLI_MODEL_LEN + 1);
        assert!(validate_cli_model_name(&too_long).is_err());
        assert!(validate_cli_model_name("--bad").is_err());
        assert!(validate_cli_model_name("bad model").is_err());

        let cmd = build_safe_cli_command(
            std::path::Path::new("/bin/echo"),
            &["hello".to_string()],
            Some(std::path::Path::new("/tmp")),
        )
        .expect("unix build_safe_cli_command");
        assert_eq!(
            cmd.as_std().get_program(),
            std::ffi::OsStr::new("/bin/echo")
        );

        let ps1_err = build_safe_cli_command(
            std::path::Path::new("/tmp/fake-cli.ps1"),
            &["--version".to_string()],
            None,
        )
        .expect_err("unix build_safe_cli_command must reject .ps1");
        assert!(ps1_err.contains("PowerShell"), "unexpected err: {ps1_err}");

        #[cfg(unix)]
        {
            let dir = std::env::temp_dir().join(format!(
                "niko-ps1-symlink-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).expect("mkdir");
            let real_ps1 = dir.join("real.ps1");
            std::fs::write(&real_ps1, "Write-Output 'hi'\n").expect("write real ps1");
            let link = dir.join("disguised-bin");
            if std::os::unix::fs::symlink(&real_ps1, &link).is_ok() {
                let sym_err = build_safe_cli_command(&link, &["--version".to_string()], None)
                    .expect_err("symlink resolving to .ps1 must be rejected");
                assert!(sym_err.contains("PowerShell"), "unexpected err: {sym_err}");
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn w3c2_command_cache_evicts_stale_entries_and_returns_existing() {
        let key = format!("w3c2-cache-{}", uuid::Uuid::new_v4().simple());
        let stale = std::env::temp_dir().join(format!("{key}-missing-bin"));
        cache_command(key.clone(), stale);
        assert!(cached_command(&key).is_none());

        let live = std::env::temp_dir().join(format!("{key}-live-bin"));
        std::fs::write(&live, b"stub").expect("write stub");
        cache_command(key.clone(), live.clone());
        assert_eq!(cached_command(&key), Some(live.clone()));
        let _ = std::fs::remove_file(&live);
    }

    #[test]
    fn w3c2_find_cli_command_returns_cached_hit_and_missing_error() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        rt.block_on(async {
            let key = format!("w3c2-hit-{}", uuid::Uuid::new_v4().simple());
            let live = std::env::temp_dir().join(format!("{key}-bin"));
            std::fs::write(&live, b"stub").expect("write stub");
            cache_command(key.clone(), live.clone());
            let found = find_cli_command(&key, &[]).await.expect("cache hit");
            assert_eq!(found, live);
            let _ = std::fs::remove_file(&live);

            let missing = format!(
                "niko-nonexistent-cli-w3c2-{}",
                uuid::Uuid::new_v4().simple()
            );
            let err = find_cli_command(&missing, &[]).await.unwrap_err();
            assert!(err.contains("not found on PATH"), "unexpected err: {err}");

            let _ = child_path_env().await;
        });
    }

    #[cfg(unix)]
    #[test]
    fn w3c2_unix_executable_bit_distinguishes_0755_and_0644() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "niko-cli-resolver-w3c2-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let exec_file = dir.join("tool-exec");
        let non_exec_file = dir.join("tool-noexec");
        std::fs::write(&exec_file, b"#!/bin/sh\nexit 0\n").expect("write exec");
        std::fs::write(&non_exec_file, b"#!/bin/sh\nexit 0\n").expect("write non-exec");
        std::fs::set_permissions(&exec_file, std::fs::Permissions::from_mode(0o755))
            .expect("chmod 755");
        std::fs::set_permissions(&non_exec_file, std::fs::Permissions::from_mode(0o644))
            .expect("chmod 644");

        let resolved = which::which_in("tool-exec", Some(&dir), ".").expect("0755 found");
        assert_eq!(resolved, PathBuf::from(&exec_file));
        assert!(
            which::which_in("tool-noexec", Some(&dir), ".").is_err(),
            "0644 file must not resolve as executable"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::{find_windows_cli_command_with_env, windows_user_npm_bin_dir};
    use std::path::PathBuf;

    #[test]
    fn windows_user_npm_bin_dir_prefers_appdata() {
        let root = tempdir_for_test();
        let app_data = root.join("Roaming");
        let npm_dir = app_data.join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();

        assert_eq!(
            windows_user_npm_bin_dir(Some(&app_data), None),
            Some(npm_dir)
        );
    }

    #[test]
    fn windows_user_npm_bin_dir_falls_back_to_userprofile() {
        let root = tempdir_for_test();
        let user_profile = root.join("profile");
        let npm_dir = user_profile.join("AppData").join("Roaming").join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();

        assert_eq!(
            windows_user_npm_bin_dir(None, Some(&user_profile)),
            Some(npm_dir)
        );
    }

    #[test]
    fn finds_windows_cli_command_in_appdata_npm_even_without_path_lookup() {
        let root = tempdir_for_test();
        let app_data = root.join("Roaming");
        let npm_dir = app_data.join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        let shim = npm_dir.join("claude.cmd");
        std::fs::write(&shim, "@echo off").unwrap();

        let resolved = find_windows_cli_command_with_env(
            "claude",
            &["claude.exe".to_string(), "claude.cmd".to_string()],
            Some(&app_data),
            None,
        );

        assert_eq!(resolved, Some(shim));
    }

    #[test]
    fn ignores_windows_powershell_shim_when_cmd_is_missing() {
        let root = tempdir_for_test();
        let app_data = root.join("Roaming");
        let npm_dir = app_data.join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        let shim = npm_dir.join("claude.ps1");
        std::fs::write(&shim, "Write-Output test").unwrap();

        let resolved = find_windows_cli_command_with_env(
            "claude",
            &["claude.exe".to_string(), "claude.cmd".to_string()],
            Some(&app_data),
            None,
        );

        assert_eq!(resolved, None);
        assert!(
            super::build_safe_cli_command(&shim, &["--version".to_string()], None).is_err(),
            "direct .ps1 execution must be rejected"
        );
    }

    #[test]
    fn aud_s05_validate_cli_model_name_rejects_option_and_shell_injection() {
        assert_eq!(super::validate_cli_model_name("").unwrap(), None);
        assert_eq!(super::validate_cli_model_name("   ").unwrap(), None);
        assert_eq!(
            super::validate_cli_model_name("claude-sonnet-4-5").unwrap(),
            Some("claude-sonnet-4-5".to_string())
        );
        assert_eq!(
            super::validate_cli_model_name("openai/gpt-5.2:latest").unwrap(),
            Some("openai/gpt-5.2:latest".to_string())
        );
        for bad in [
            "--dangerously-skip-permissions",
            "-c",
            "gpt-5 & calc.exe",
            "gpt-5|whoami",
            "gpt-5\n--flag",
            "gpt-5%PATH%",
        ] {
            assert!(
                super::validate_cli_model_name(bad).is_err(),
                "must reject unsafe model string: {bad:?}"
            );
        }
    }

    #[test]
    fn aud_s05_batch_fallback_rejects_cmd_metachars_when_not_npm_shim() {
        let root = tempdir_for_test();
        let custom_cmd = root.join("custom-cli.cmd");
        std::fs::write(&custom_cmd, "@echo off\r\necho hi\r\n").unwrap();

        assert!(
            super::build_safe_cli_command(
                &custom_cmd,
                &["--model".to_string(), "gpt-5&calc".to_string()],
                Some(&root),
            )
            .is_err(),
            "non-npm .cmd with metacharacter arg must be rejected"
        );
        assert!(
            super::build_safe_cli_command(
                &custom_cmd,
                &["--model".to_string(), "gpt-5".to_string()],
                Some(&root),
            )
            .is_ok(),
            "non-npm .cmd with clean args should still be allowed"
        );
    }

    #[test]
    fn w3c2_windows_user_npm_bin_dir_none_and_ps1_candidate_skipped() {
        let root = tempdir_for_test();
        let missing_dir = root.join("missing");
        assert_eq!(windows_user_npm_bin_dir(None, None), None);
        assert_eq!(windows_user_npm_bin_dir(Some(&missing_dir), None), None);

        let app_data = root.join("Roaming");
        let npm_dir = app_data.join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::write(npm_dir.join("codex.ps1"), "Write-Output hi").unwrap();
        let resolved = find_windows_cli_command_with_env(
            "codex",
            &["codex.PS1".to_string()],
            Some(&app_data),
            None,
        );
        assert_eq!(resolved, None);
    }

    #[test]
    fn wave5b_windows_build_safe_cli_rejects_forbidden_shells_and_batch_symlinks() {
        for forbidden in [
            r"C:\Windows\System32\cmd.exe",
            "cmd",
            "command.com",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            "pwsh.exe",
            "wscript.exe",
            "cscript.exe",
            "mshta.exe",
        ] {
            let err = super::build_safe_cli_command(
                std::path::Path::new(forbidden),
                &["/c".to_string(), "echo".to_string()],
                None,
            )
            .expect_err("forbidden Windows shell must be rejected");
            assert!(
                err.contains("forbidden Windows shell"),
                "unexpected err for {forbidden}: {err}"
            );
        }

        // 若当前进程具备创建文件符号链接权限，验证无 .cmd 后缀符号链接指向 .cmd 时仍触发批处理元字符拦截。
        let root = tempdir_for_test();
        let target_cmd = root.join("real-tool.cmd");
        std::fs::write(&target_cmd, "@echo off\r\necho hi\r\n").unwrap();
        let link_exe = root.join("disguised-tool.exe");
        if std::os::windows::fs::symlink_file(&target_cmd, &link_exe).is_ok() {
            assert!(
                super::build_safe_cli_command(
                    &link_exe,
                    &["--model".to_string(), "gpt-5&calc".to_string()],
                    Some(&root),
                )
                .is_err(),
                "symlink to .cmd must still trigger batch metachar rejection"
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    fn tempdir_for_test() -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("niko-buddy-cli-resolver-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

#[cfg(test)]
#[path = "cli_resolver_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "cli_resolver_w3c5_tests.rs"]
mod w3c5_tests;
