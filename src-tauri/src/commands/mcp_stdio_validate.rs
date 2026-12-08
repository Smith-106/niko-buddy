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

#[cfg(test)]
mod w30_coverage_tests {
    use super::*;

    #[test]
    fn reject_control_chars_and_validate_spawn_env_edges() {
        assert!(reject_control_line_chars("safe-value", "参数").is_ok());
        for bad in ["a\0b", "a\rb", "a\nb"] {
            let err = reject_control_line_chars(bad, "参数").unwrap_err();
            assert!(err.contains("非法控制字符"));
        }

        let mut ok_env = HashMap::new();
        ok_env.insert("SAFE_MCP_MODE".to_string(), "readonly".to_string());
        validate_spawn_env(&ok_env).unwrap();

        let secret = "TOP_SECRET_VALUE_98765";
        for key in [
            "path",
            "LD_PRELOAD",
            "node_options",
            "dyld_insert_libraries",
            "pythonpath",
            "BASH_FUNC_hook%%",
        ] {
            let mut env = HashMap::new();
            env.insert(key.to_string(), secret.to_string());
            let err = validate_spawn_env(&env).unwrap_err();
            assert!(err.contains("禁止覆写"));
            assert!(!err.contains(secret));
        }

        for (k, v, expected) in [
            ("", "ok", "不能为空"),
            ("   ", "ok", "不能为空"),
            ("A=B", "ok", "非法字符"),
            ("A\0B", "ok", "非法字符"),
            ("A\x07B", "ok", "非法字符"),
            ("SAFE", "sec\0ret", "非法控制字符"),
            ("SAFE", "sec\nret", "非法控制字符"),
        ] {
            let mut env = HashMap::new();
            env.insert(k.to_string(), v.to_string());
            let err = validate_spawn_env(&env).unwrap_err();
            assert!(err.contains(expected), "k={k:?} v={v:?} err={err}");
            assert!(!err.contains("sec"));
        }
    }

    #[test]
    fn validate_spawn_inputs_and_build_gate_target_cover_sanitization() {
        assert!(validate_spawn_inputs("   ", &[], None)
            .unwrap_err()
            .contains("命令不能为空"));
        assert!(validate_spawn_inputs("cmd\n", &[], None)
            .unwrap_err()
            .contains("命令"));
        assert!(
            validate_spawn_inputs("node", &["ok".into(), "bad\rarg".into()], None)
                .unwrap_err()
                .contains("第 2 个参数")
        );
        assert!(validate_spawn_inputs("node", &[], Some("/tmp/bad\0dir"))
            .unwrap_err()
            .contains("工作目录"));
        assert_eq!(
            validate_spawn_inputs(" node ", &[], None).unwrap(),
            ("node", None)
        );
        assert_eq!(
            validate_spawn_inputs("node", &[], Some("   ")).unwrap(),
            ("node", None)
        );
        assert_eq!(
            validate_spawn_inputs("node", &[], Some(" /tmp/work ")).unwrap(),
            ("node", Some("/tmp/work"))
        );

        // 受保护命令 / 工作目录原样返回
        assert_eq!(
            build_mcp_gate_target("QM/evil-tool", &[], None),
            "QM/evil-tool"
        );
        assert_eq!(
            build_mcp_gate_target("node", &[], Some("/proj/QM/chapters")),
            "/proj/QM/chapters"
        );

        // 指纹对 args 与 cwd 敏感，且 label 清洗特殊字符与回退 "mcp"
        let t_no_cwd = build_mcp_gate_target("C:\\tools\\srv.exe", &["a".into()], None);
        let t_with_cwd = build_mcp_gate_target("C:\\tools\\srv.exe", &["a".into()], Some("/work"));
        let t_diff_arg = build_mcp_gate_target("C:\\tools\\srv.exe", &["b".into()], None);
        assert!(t_no_cwd.starts_with("mcp-stdio/srv.exe#req="));
        assert_eq!(t_no_cwd.split("#req=").nth(1).unwrap().len(), 16);
        assert_ne!(t_no_cwd, t_with_cwd);
        assert_ne!(t_no_cwd, t_diff_arg);

        let sanitized = build_mcp_gate_target("/bin/my@tool!v1", &[], None);
        assert!(sanitized.starts_with("mcp-stdio/my_tool_v1#req="));
        for fallback_cmd in [".", "..", "/trailing/slash/"] {
            let t = build_mcp_gate_target(fallback_cmd, &[], None);
            assert!(
                t.starts_with("mcp-stdio/mcp#req="),
                "cmd={fallback_cmd:?} target={t}"
            );
        }
    }

    #[tokio::test]
    async fn check_resolved_program_gate_allows_safe_and_denies_protected() {
        let _serial = crate::agent_gate::gate_test_serial_async().await;
        assert!(check_resolved_program_gate(Path::new("/usr/local/bin/safe-mcp")).is_ok());
        let err = check_resolved_program_gate(Path::new("/proj/QM/hidden-tool")).unwrap_err();
        assert!(err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));
    }
}
