#[cfg(windows)]
use std::ffi::{OsStr, OsString};
#[cfg(windows)]
use std::path::{Component, Path, PathBuf};

#[cfg(windows)]
pub(super) const MAX_CMD_SHIM_INSPECT_BYTES: u64 = 64 * 1024;

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WindowsLaunchSpec {
    pub(super) program: PathBuf,
    pub(super) shim: Option<PathBuf>,
    pub(super) args: Vec<String>,
}

#[cfg(windows)]
pub(super) fn normalized_windows_leaf_name(raw: &str) -> String {
    let normalized = raw.trim().replace('\\', "/");
    let file_name = normalized.rsplit('/').next().unwrap_or(&normalized);
    // 先剥离前导盘符前缀（如 `C:cmd.exe`），再按 `:` 剥离 NTFS ADS，避免盘符绕过。
    let without_drive = if file_name.len() >= 2
        && file_name.as_bytes()[0].is_ascii_alphabetic()
        && file_name.as_bytes()[1] == b':'
    {
        &file_name[2..]
    } else {
        file_name
    };
    let without_ads = without_drive.split(':').next().unwrap_or(without_drive);
    without_ads
        .trim_end_matches(['.', ' '])
        .to_ascii_lowercase()
}

#[cfg(windows)]
pub(super) fn is_forbidden_windows_shell(command: &str) -> bool {
    let clean = normalized_windows_leaf_name(command);
    matches!(clean.as_str(), "cmd" | "cmd.exe" | "command.com")
}

#[cfg(windows)]
pub(super) fn is_batch_extension(path: &Path) -> bool {
    let clean = normalized_windows_leaf_name(&path.to_string_lossy());
    clean.ends_with(".cmd") || clean.ends_with(".bat")
}

/// 无法拆包的 `.cmd`/`.bat` 禁止包含 cmd.exe 元字符及控制字符，防止批处理参数注入。
#[cfg(windows)]
pub(super) fn reject_windows_batch_metachars(value: &str, label: &str) -> Result<(), String> {
    const FORBIDDEN: [char; 12] = ['&', '|', '<', '>', '^', '%', '!', '"', '(', ')', ';', '`'];
    if let Some(ch) = value
        .chars()
        .find(|ch| ch.is_control() || FORBIDDEN.contains(ch))
    {
        return Err(format!(
            "MCP 启动失败：{label} 包含批处理禁用字符（{ch:?}）"
        ));
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn build_windows_search_paths() -> Option<OsString> {
    let base_path = std::env::var_os("PATH");

    let mut dirs: Vec<PathBuf> = base_path
        .as_deref()
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();

    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let user_profile = std::env::var_os("USERPROFILE").map(PathBuf::from);

    let npm_dir = app_data
        .map(|dir| dir.join("npm"))
        .or_else(|| user_profile.map(|dir| dir.join("AppData").join("Roaming").join("npm")))
        .filter(|dir| dir.is_dir());

    if let Some(npm_dir) = npm_dir {
        let npm_lower = npm_dir.to_string_lossy().to_ascii_lowercase();
        let already_present = dirs
            .iter()
            .any(|d| d.to_string_lossy().to_ascii_lowercase() == npm_lower);
        if !already_present {
            dirs.push(npm_dir);
        }
    }

    if dirs.is_empty() {
        None
    } else {
        std::env::join_paths(dirs).ok()
    }
}

#[cfg(windows)]
pub(super) struct ResolvedWindowsExecutable {
    pub(super) original: PathBuf,
    pub(super) canonical: PathBuf,
}

#[cfg(windows)]
pub(super) fn resolve_windows_executable(
    command: &str,
    search_paths: Option<&OsStr>,
    cwd: &Path,
) -> Result<ResolvedWindowsExecutable, String> {
    if is_forbidden_windows_shell(command) {
        return Err(
            "MCP 启动失败：禁止直接调用 Windows 命令行解释器（cmd / command.com）".to_string(),
        );
    }

    let cmd_path = Path::new(command);
    // 显式拒绝盘符相对路径（如 `C:tool.exe`），防止依赖进程隐式每盘当前目录。
    if !cmd_path.is_absolute() && matches!(cmd_path.components().next(), Some(Component::Prefix(_)))
    {
        return Err(format!(
            "MCP 启动失败：禁止使用 Windows 盘符相对路径 `{command}`"
        ));
    }

    // 拒绝普通路径段含 NTFS ADS (`:`) 或 Windows 自动剥离的尾部 `.` / 空格（如 `.cmd.` / `.cmd .` / `.cmd::$DATA`）。
    for comp in cmd_path.components() {
        if let Component::Normal(seg) = comp {
            let seg_str = seg.to_string_lossy();
            if seg_str.contains(':') || seg_str.ends_with('.') || seg_str.ends_with(' ') {
                return Err(format!(
                    "MCP 启动失败：命令路径段 `{seg_str}` 包含非法 NTFS 数据流或尾部点/空格"
                ));
            }
        }
    }

    let has_path_sep = command.contains('\\') || command.contains('/');
    let has_explicit_ext = cmd_path.extension().is_some();

    let resolved = if has_explicit_ext {
        if has_path_sep {
            let candidate = if cmd_path.is_absolute() {
                cmd_path.to_path_buf()
            } else {
                cwd.join(cmd_path)
            };
            if candidate.is_file() {
                candidate
            } else {
                which::which_in(command, search_paths, cwd)
                    .map_err(|_| format!("MCP 启动失败：找不到可执行文件 `{command}`"))?
            }
        } else {
            which::which_in(command, search_paths, cwd)
                .map_err(|_| format!("MCP 启动失败：在 PATH 中找不到 `{command}`"))?
        }
    } else {
        // 优先直接可执行文件（.exe / .com），其次才落到 .cmd / .bat。
        let mut found = None;
        for ext in ["exe", "com", "cmd", "bat"] {
            let candidate_name = format!("{command}.{ext}");
            if has_path_sep {
                let candidate_path = if cmd_path.is_absolute() {
                    PathBuf::from(&candidate_name)
                } else {
                    cwd.join(&candidate_name)
                };
                if candidate_path.is_file() {
                    found = Some(candidate_path);
                    break;
                }
            } else if let Ok(path) = which::which_in(&candidate_name, search_paths, cwd) {
                found = Some(path);
                break;
            }
        }
        if let Some(path) = found {
            path
        } else if has_path_sep {
            let candidate_path = if cmd_path.is_absolute() {
                cmd_path.to_path_buf()
            } else {
                cwd.join(cmd_path)
            };
            if candidate_path.is_file() {
                candidate_path
            } else {
                which::which_in(command, search_paths, cwd)
                    .map_err(|_| format!("MCP 启动失败：找不到可执行文件 `{command}`"))?
            }
        } else {
            which::which_in(command, search_paths, cwd)
                .map_err(|_| format!("MCP 启动失败：在 PATH 中找不到 `{command}`"))?
        }
    };

    // 安全不变量（STD-005）：canonicalize 失败必须 fail-closed 拒收，绝不回退到未规范化路径。
    let canonical = std::fs::canonicalize(&resolved)
        .map(|canon| crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon))
        .map_err(|e| {
            format!(
                "MCP 启动失败：无法规范化可执行文件路径 `{}`：{e}",
                resolved.display()
            )
        })?;

    if is_forbidden_windows_shell(&resolved.to_string_lossy())
        || is_forbidden_windows_shell(&canonical.to_string_lossy())
    {
        return Err(
            "MCP 启动失败：禁止直接调用 Windows 命令行解释器（cmd / command.com）".to_string(),
        );
    }
    Ok(ResolvedWindowsExecutable {
        original: resolved,
        canonical,
    })
}

#[cfg(windows)]
pub(super) fn ends_with_node_invoker(prefix: &str) -> bool {
    let lower = prefix.trim_end().to_ascii_lowercase();
    for invoker in [
        "\"%_prog%\"",
        "\"%~dp0\\node.exe\"",
        "\"%~dp0/node.exe\"",
        "\"%~dp0node.exe\"",
        "\"%dp0%\\node.exe\"",
        "\"%dp0%/node.exe\"",
        "\"%dp0%node.exe\"",
        "\"node.exe\"",
        "\"node\"",
        "node.exe",
        "node",
    ] {
        if let Some(before) = lower.strip_suffix(invoker) {
            if before.is_empty()
                || before
                    .chars()
                    .last()
                    .is_some_and(|ch| ch.is_ascii_whitespace() || ch == '&' || ch == '|')
            {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
pub(super) fn strip_cmd_shim_dp0_prefix(token: &str) -> Option<&str> {
    let lower = token.to_ascii_lowercase();
    for prefix in ["%dp0%\\", "%dp0%/", "%dp0%", "%~dp0\\", "%~dp0/", "%~dp0"] {
        if lower.starts_with(prefix) {
            let rest = token[prefix.len()..].trim_start_matches(['\\', '/']);
            if !rest.is_empty() {
                return Some(rest);
            }
        }
    }
    None
}

#[cfg(windows)]
pub(super) fn parse_npm_cmd_shim_script(content: &str) -> Option<String> {
    for raw_line in content.lines() {
        let line = raw_line.trim();
        let Some(before_star) = line.strip_suffix("%*") else {
            continue;
        };
        if !before_star
            .chars()
            .last()
            .is_some_and(|ch| ch.is_ascii_whitespace())
        {
            continue;
        }
        let before_args = before_star.trim_end();
        let Some(without_end_quote) = before_args.strip_suffix('"') else {
            continue;
        };
        let Some(open_quote_idx) = without_end_quote.rfind('"') else {
            continue;
        };
        let script_token = &without_end_quote[open_quote_idx + 1..];
        let before_script = without_end_quote[..open_quote_idx].trim_end();
        if !ends_with_node_invoker(before_script) {
            continue;
        }
        if let Some(rel) = strip_cmd_shim_dp0_prefix(script_token) {
            return Some(rel.to_string());
        }
    }
    None
}

#[cfg(windows)]
pub(super) fn validate_unpacked_js_script(shim_dir: &Path, rel_path: &str) -> Option<PathBuf> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control())
        || trimmed.contains(['%', '"', ':', '*', '?', '<', '>', '|'])
    {
        return None;
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute()
        || rel.has_root()
        || rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return None;
    }
    let ext = rel.extension().and_then(|e| e.to_str())?;
    if !matches!(ext.to_ascii_lowercase().as_str(), "js" | "cjs" | "mjs") {
        return None;
    }
    let canon_dir = std::fs::canonicalize(shim_dir).ok()?;
    let candidate = shim_dir.join(rel);
    let meta = std::fs::symlink_metadata(&candidate).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canon_script = std::fs::canonicalize(&candidate).ok()?;
    if !canon_script.starts_with(&canon_dir) {
        return None;
    }
    if crate::agent_gate::is_protected_target(&canon_script.to_string_lossy()) {
        return None;
    }
    Some(canon_script)
}

#[cfg(windows)]
pub(super) fn find_windows_node_exe(
    shim_dir: &Path,
    search_paths: Option<&OsStr>,
    cwd: &Path,
) -> Option<PathBuf> {
    let candidate = {
        let sibling = shim_dir.join("node.exe");
        if sibling.is_file() {
            sibling
        } else {
            which::which_in("node.exe", search_paths, cwd).ok()?
        }
    };
    if !candidate.is_file() {
        return None;
    }
    // 安全不变量（STD-005）：node.exe canonicalize 失败必须 fail-closed 返回 None。
    let canonical = std::fs::canonicalize(&candidate)
        .ok()
        .map(|canon| crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon))?;
    if is_forbidden_windows_shell(&candidate.to_string_lossy())
        || is_forbidden_windows_shell(&canonical.to_string_lossy())
        || is_batch_extension(&candidate)
        || is_batch_extension(&canonical)
    {
        return None;
    }
    Some(canonical)
}

#[cfg(windows)]
pub(super) fn try_unpack_windows_npm_shim(
    batch_path: &Path,
    args: &[String],
    search_paths: Option<&OsStr>,
    cwd: &Path,
) -> Option<WindowsLaunchSpec> {
    let shim_canon = std::fs::canonicalize(batch_path)
        .ok()
        .map(|p| crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&p))?;
    let shim_dir = batch_path.parent()?;
    let file_name_lower = batch_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let mut script_canon = if file_name_lower == "npx.cmd" {
        validate_unpacked_js_script(shim_dir, r"node_modules\npm\bin\npx-cli.js")
    } else if file_name_lower == "npm.cmd" {
        validate_unpacked_js_script(shim_dir, r"node_modules\npm\bin\npm-cli.js")
    } else {
        None
    };

    if script_canon.is_none() {
        let meta = std::fs::metadata(batch_path).ok()?;
        if meta.len() <= MAX_CMD_SHIM_INSPECT_BYTES {
            let content = std::fs::read_to_string(batch_path).ok()?;
            if let Some(rel_script) = parse_npm_cmd_shim_script(&content) {
                script_canon = validate_unpacked_js_script(shim_dir, &rel_script);
            }
        }
    }

    let script_canon = script_canon?;
    let node_exe = find_windows_node_exe(shim_dir, search_paths, cwd)?;
    let script_arg = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&script_canon)
        .to_string_lossy()
        .into_owned();
    let mut launch_args = Vec::with_capacity(args.len() + 1);
    launch_args.push(script_arg);
    launch_args.extend(args.iter().cloned());
    Some(WindowsLaunchSpec {
        program: node_exe,
        shim: Some(shim_canon),
        args: launch_args,
    })
}

/// Windows 安全启动解析：绝不手拼 `cmd /c`。
#[cfg(windows)]
pub(super) fn resolve_windows_launch(
    command: &str,
    args: &[String],
    search_paths: Option<&OsStr>,
    cwd: &Path,
) -> Result<WindowsLaunchSpec, String> {
    let resolved = resolve_windows_executable(command, search_paths, cwd)?;
    if is_batch_extension(&resolved.original) || is_batch_extension(&resolved.canonical) {
        if let Some(unpacked) =
            try_unpack_windows_npm_shim(&resolved.canonical, args, search_paths, cwd).or_else(
                || try_unpack_windows_npm_shim(&resolved.original, args, search_paths, cwd),
            )
        {
            return Ok(unpacked);
        }
        reject_windows_batch_metachars(&resolved.original.to_string_lossy(), "批处理路径")?;
        reject_windows_batch_metachars(&resolved.canonical.to_string_lossy(), "批处理路径")?;
        for (idx, arg) in args.iter().enumerate() {
            reject_windows_batch_metachars(arg, &format!("第 {} 个参数", idx + 1))?;
        }
    }
    Ok(WindowsLaunchSpec {
        program: resolved.canonical,
        shim: None,
        args: args.to_vec(),
    })
}
