// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `mcp_stdio` 启动参数、环境变量黑名单与 `agent_gate` 目标校验子模块。
//! 自 `mcp_stdio.rs` 剥离以保持单文件体积低于棘轮上限。

use std::collections::HashMap;
use std::path::Path;
#[cfg(not(windows))]
use std::path::PathBuf;

use sha2::{Digest, Sha256};

fn reject_control_line_chars(value: &str, label: &str) -> Result<(), String> {
    if value.contains(['\0', '\r', '\n']) {
        return Err(format!("MCP 启动失败：{label} 包含非法控制字符"));
    }
    Ok(())
}

/// 禁止通过 `options.env` 覆写的危险环境变量精确黑名单（大小写不敏感）。
const FORBIDDEN_SPAWN_ENV_KEYS: [&str; 20] = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "RUBYOPT",
    "RUBYLIB",
    "PERL5OPT",
    "PERL5LIB",
    "BASH_ENV",
    "ENV",
    "IFS",
    "COMSPEC",
    "PATHEXT",
    "PROMPT_COMMAND",
    "ELECTRON_RUN_AS_NODE",
    "PATH",
    "APPDATA",
    "USERPROFILE",
];

/// 禁止通过 `options.env` 覆写的危险环境变量前缀（大小写不敏感）。
const FORBIDDEN_SPAWN_ENV_PREFIXES: [&str; 3] = ["DYLD_", "PYTHON", "BASH_FUNC_"];

/// 校验子进程环境变量：拒空 key、非法字符与进程劫持类环境变量，且错误消息绝不回显 value。
pub(super) fn validate_spawn_env(env: &HashMap<String, String>) -> Result<(), String> {
    for (key, value) in env {
        let trimmed_key = key.trim();
        if trimmed_key.is_empty() {
            return Err("MCP 启动失败：环境变量名不能为空".to_string());
        }
        if key.contains('=') || key.chars().any(|c| c == '\0' || c.is_control()) {
            return Err("MCP 启动失败：环境变量名包含非法字符".to_string());
        }
        if value.chars().any(|c| c == '\0' || c.is_control()) {
            return Err(format!(
                "MCP 启动失败：环境变量 `{trimmed_key}` 的值包含非法控制字符"
            ));
        }
        let upper = trimmed_key.to_ascii_uppercase();
        if FORBIDDEN_SPAWN_ENV_KEYS.contains(&upper.as_str())
            || FORBIDDEN_SPAWN_ENV_PREFIXES
                .iter()
                .any(|prefix| upper.starts_with(prefix))
        {
            return Err(format!(
                "MCP 启动失败：禁止覆写受保护环境变量 `{trimmed_key}`"
            ));
        }
    }
    Ok(())
}

pub(super) fn check_resolved_program_gate(program: &Path) -> Result<(), String> {
    let resolved_program = program.to_string_lossy();
    if crate::agent_gate::is_protected_target(&resolved_program) {
        let resolved_gate = crate::agent_gate::gate_authorize(
            "runCommand",
            &resolved_program,
            crate::agent_gate::GateActor::Cli,
        );
        if !resolved_gate.may_proceed() {
            return Err(crate::agent_gate::gate_error(&resolved_gate));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn resolve_unix_executable(command: &str, cwd: &Path) -> Result<PathBuf, String> {
    let cmd_path = Path::new(command);
    let resolved = if command.contains('/') {
        let candidate = if cmd_path.is_absolute() {
            cmd_path.to_path_buf()
        } else {
            cwd.join(cmd_path)
        };
        if candidate.is_file() {
            candidate
        } else {
            return Err(format!("MCP 启动失败：找不到可执行文件 `{command}`"));
        }
    } else {
        let host_path = std::env::var_os("PATH");
        which::which_in(command, host_path.as_deref(), cwd)
            .map_err(|_| format!("MCP 启动失败：在 PATH 中找不到 `{command}`"))?
    };
    std::fs::canonicalize(&resolved)
        .map_err(|e| format!("MCP 启动失败：无法规范化可执行文件路径 `{command}`：{e}"))
}

pub(super) fn validate_spawn_inputs<'a>(
    command: &'a str,
    args: &[String],
    cwd: Option<&'a str>,
) -> Result<(&'a str, Option<&'a str>), String> {
    reject_control_line_chars(command, "命令")?;
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() {
        return Err("MCP 启动失败：命令不能为空".to_string());
    }
    for (idx, arg) in args.iter().enumerate() {
        reject_control_line_chars(arg, &format!("第 {} 个参数", idx + 1))?;
    }
    let trimmed_cwd = match cwd {
        Some(raw_cwd) => {
            reject_control_line_chars(raw_cwd, "工作目录")?;
            let trimmed = raw_cwd.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        None => None,
    };
    Ok((trimmed_cmd, trimmed_cwd))
}

/// 构造 `agent_gate` 目标：
/// - 若 `command` 或 `cwd` 命中真源保护区，原样上送保护目标，触发硬拒绝；
/// - 否则把 `(command, args, cwd)` 长度前缀哈希后纳入 `#req=`，使不同 MCP 服务拥有不同指纹，
///   避免连续启动 3 个不同 MCP 误触发循环熔断。
pub(super) fn build_mcp_gate_target(command: &str, args: &[String], cwd: Option<&str>) -> String {
    if crate::agent_gate::is_protected_target(command) {
        return command.to_string();
    }
    if let Some(dir) = cwd {
        if crate::agent_gate::is_protected_target(dir) {
            return dir.to_string();
        }
    }

    let mut hasher = Sha256::new();
    let mut feed = |bytes: &[u8]| {
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    };
    feed(command.as_bytes());
    feed(&(args.len() as u64).to_le_bytes());
    for arg in args {
        feed(arg.as_bytes());
    }
    if let Some(dir) = cwd {
        feed(b"cwd");
        feed(dir.as_bytes());
    } else {
        feed(b"no-cwd");
    }
    let digest = hasher.finalize();
    let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();

    let label_raw = command
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("mcp")
        .to_string();
    let label: String = label_raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let label = if label.is_empty() || label == "." || label == ".." {
        "mcp"
    } else {
        label.as_str()
    };
    format!("mcp-stdio/{label}#req={hex}")
}
