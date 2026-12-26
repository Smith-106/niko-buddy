// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 官方公开的本地 MCP 启动参数与环境变量契约（CLI `--mcp-*` / Env `NIKO_BUDDY_MCP_*`）。
//!
//! ## 优先级与安全不变量
//!
//! 1. **端口来源优先级**：CLI `--mcp-port` > 环境变量 `NIKO_BUDDY_MCP_PORT` > 持久化文件
//!    `app_data_dir/mcp-server-port.json` > 默认端口 `45871`（始终仅绑 `127.0.0.1`，绝不开放 `0.0.0.0`）。
//! 2. **默认不自动监听**：未显式传入 `--mcp-autostart` / `NIKO_BUDDY_MCP_AUTOSTART=1` 时保持关闭。
//! 3. **未知权限域 fail-closed**：`--mcp-scope` / `NIKO_BUDDY_MCP_SCOPE` 支持
//!    `read` / `settings` / `project` / `auto` / `full`；若传入未知或缺失值，
//!    必须 **fail-closed** 拒绝自动启动并记录结构化告警，绝不静默降级。

use super::handle::validate_configurable_port;
use super::session::SessionScope;

/// 公开环境变量：覆盖本地回环 MCP 监听端口（1024..=65535）。
pub const ENV_MCP_PORT: &str = "NIKO_BUDDY_MCP_PORT";
/// 公开环境变量：显式启用启动时自动开启本地回环 MCP 服务（`1` / `true` / `yes` / `on`）。
pub const ENV_MCP_AUTOSTART: &str = "NIKO_BUDDY_MCP_AUTOSTART";
/// 公开环境变量：自动启动时的初始权限域（支持 `read` / `settings` / `project` / `auto` / `full`）。
pub const ENV_MCP_SCOPE: &str = "NIKO_BUDDY_MCP_SCOPE";

/// 公开 CLI 启动参数：覆盖本地回环 MCP 监听端口。
pub const CLI_FLAG_MCP_PORT: &str = "--mcp-port";
/// 公开 CLI 启动参数：显式启用启动时自动开启本地回环 MCP 服务。
pub const CLI_FLAG_MCP_AUTOSTART: &str = "--mcp-autostart";
/// 公开 CLI 启动参数：自动启动时的初始权限域（支持 `read` / `settings` / `project` / `auto` / `full`）。
pub const CLI_FLAG_MCP_SCOPE: &str = "--mcp-scope";

/// 当前已配置 MCP 监听端口的真源标记（用于 `app.status` 诊断回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum McpPortSource {
    #[default]
    Default = 0,
    Persisted = 1,
    Env = 2,
    Cli = 3,
}

impl McpPortSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Persisted => "persisted",
            Self::Env => "env",
            Self::Cli => "cli",
        }
    }

    pub fn to_u8(self) -> u8 {
        self as u8
    }

    pub fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Persisted,
            2 => Self::Env,
            3 => Self::Cli,
            _ => Self::Default,
        }
    }
}

/// 从 CLI 与环境变量解析得到的本地 MCP 启动契约。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpStartupConfig {
    pub port_override: Option<(u16, McpPortSource)>,
    pub autostart: bool,
    pub autostart_explicit: bool,
    pub autostart_scope: SessionScope,
    pub warnings: Vec<String>,
}

impl Default for McpStartupConfig {
    fn default() -> Self {
        Self {
            port_override: None,
            autostart: false,
            autostart_explicit: false,
            autostart_scope: SessionScope::Read,
            warnings: Vec::new(),
        }
    }
}

fn parse_bool_flag(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn parse_port_value(raw: &str, label: &str) -> Result<u16, String> {
    let trimmed = raw.trim();
    let parsed = trimmed
        .parse::<u16>()
        .map_err(|_| format!("{label}: 无效端口号 `{trimmed}`（必须为 1024-65535 整数）"))?;
    validate_configurable_port(parsed).map_err(|e| format!("{label}: {e}"))
}

fn parse_startup_scope(raw: &str, label: &str) -> Result<SessionScope, String> {
    SessionScope::parse(raw.trim()).ok_or_else(|| {
        format!(
            "{label}: 未知 scope `{}`（仅允许 read / settings / project / auto / full）；已阻止自动启动",
            raw.trim()
        )
    })
}

/// 纯函数解析入口（便于单元测试注入任意参数与环境变量，避免污染进程全局环境）。
pub fn parse_startup_config_from<F>(args: &[String], get_env: F) -> McpStartupConfig
where
    F: Fn(&str) -> Option<String>,
{
    let mut cfg = McpStartupConfig::default();
    let mut scope_rejected = false;

    // 1. 先解析环境变量层（可被后续 CLI 显式参数覆盖）
    if let Some(raw_port) = get_env(ENV_MCP_PORT).filter(|s| !s.trim().is_empty()) {
        match parse_port_value(&raw_port, ENV_MCP_PORT) {
            Ok(port) => cfg.port_override = Some((port, McpPortSource::Env)),
            Err(warn) => cfg.warnings.push(warn),
        }
    }
    if let Some(raw_auto) = get_env(ENV_MCP_AUTOSTART).filter(|s| !s.trim().is_empty()) {
        match parse_bool_flag(&raw_auto) {
            Some(enabled) => {
                cfg.autostart = enabled;
                cfg.autostart_explicit = true;
            }
            None => cfg.warnings.push(format!(
                "{ENV_MCP_AUTOSTART}: 无效布尔值 `{}`（支持 1/0/true/false）",
                raw_auto.trim()
            )),
        }
    }
    if let Some(raw_scope) = get_env(ENV_MCP_SCOPE).filter(|s| !s.trim().is_empty()) {
        match parse_startup_scope(&raw_scope, ENV_MCP_SCOPE) {
            Ok(scope) => cfg.autostart_scope = scope,
            Err(warn) => {
                scope_rejected = true;
                cfg.warnings.push(warn);
            }
        }
    }

    // 2. 再解析 CLI 参数层（CLI 显式参数优先级高于环境变量）
    let mut idx = 0usize;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == CLI_FLAG_MCP_PORT {
            if let Some(next) = args.get(idx + 1) {
                match parse_port_value(next, CLI_FLAG_MCP_PORT) {
                    Ok(port) => cfg.port_override = Some((port, McpPortSource::Cli)),
                    Err(warn) => cfg.warnings.push(warn),
                }
                idx += 2;
                continue;
            }
            cfg.warnings
                .push(format!("{CLI_FLAG_MCP_PORT}: 缺少端口参数（1024-65535）"));
            idx += 1;
            continue;
        }
        if let Some(raw_val) = arg.strip_prefix("--mcp-port=") {
            match parse_port_value(raw_val, CLI_FLAG_MCP_PORT) {
                Ok(port) => cfg.port_override = Some((port, McpPortSource::Cli)),
                Err(warn) => cfg.warnings.push(warn),
            }
            idx += 1;
            continue;
        }
        if arg == CLI_FLAG_MCP_AUTOSTART {
            cfg.autostart = true;
            cfg.autostart_explicit = true;
            idx += 1;
            continue;
        }
        if let Some(raw_val) = arg.strip_prefix("--mcp-autostart=") {
            match parse_bool_flag(raw_val) {
                Some(enabled) => {
                    cfg.autostart = enabled;
                    cfg.autostart_explicit = true;
                }
                None => cfg.warnings.push(format!(
                    "{CLI_FLAG_MCP_AUTOSTART}: 无效布尔值 `{}`（支持 true/false/1/0）",
                    raw_val.trim()
                )),
            }
            idx += 1;
            continue;
        }
        if arg == CLI_FLAG_MCP_SCOPE {
            if let Some(next) = args.get(idx + 1) {
                match parse_startup_scope(next, CLI_FLAG_MCP_SCOPE) {
                    Ok(scope) => {
                        cfg.autostart_scope = scope;
                        scope_rejected = false;
                    }
                    Err(warn) => {
                        scope_rejected = true;
                        cfg.warnings.push(warn);
                    }
                }
                idx += 2;
                continue;
            }
            scope_rejected = true;
            cfg.warnings.push(format!(
                "{CLI_FLAG_MCP_SCOPE}: 缺少 scope 参数（仅允许 read / settings / project / auto / full）；已阻止自动启动"
            ));
            idx += 1;
            continue;
        }
        if let Some(raw_val) = arg.strip_prefix("--mcp-scope=") {
            match parse_startup_scope(raw_val, CLI_FLAG_MCP_SCOPE) {
                Ok(scope) => {
                    cfg.autostart_scope = scope;
                    scope_rejected = false;
                }
                Err(warn) => {
                    scope_rejected = true;
                    cfg.warnings.push(warn);
                }
            }
            idx += 1;
            continue;
        }
        idx += 1;
    }

    if scope_rejected {
        cfg.autostart = false;
        cfg.autostart_scope = SessionScope::Read;
    }

    cfg
}

impl McpStartupConfig {
    /// 从当前进程 CLI 参数与环境变量解析启动契约。
    pub fn from_process() -> Self {
        let args: Vec<String> = std::env::args().skip(1).collect();
        parse_startup_config_from(&args, |key| std::env::var(key).ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn defaults_keep_autostart_disabled_and_no_override() {
        let cfg = parse_startup_config_from(&[], env_lookup(&[]));
        assert_eq!(cfg.port_override, None);
        assert!(!cfg.autostart);
        assert_eq!(cfg.autostart_scope, SessionScope::Read);
        assert!(cfg.warnings.is_empty());
        assert_eq!(McpPortSource::Default.as_str(), "default");
        assert_eq!(
            McpPortSource::from_u8(McpPortSource::Cli.to_u8()),
            McpPortSource::Cli
        );
        assert_eq!(
            McpPortSource::from_u8(McpPortSource::Persisted.to_u8()),
            McpPortSource::Persisted
        );
        assert_eq!(
            McpPortSource::from_u8(McpPortSource::Env.to_u8()),
            McpPortSource::Env
        );
        assert_eq!(McpPortSource::from_u8(99), McpPortSource::Default);
    }

    #[test]
    fn env_vars_configure_port_autostart_and_scope() {
        let cfg = parse_startup_config_from(
            &[],
            env_lookup(&[
                (ENV_MCP_PORT, "45901"),
                (ENV_MCP_AUTOSTART, "true"),
                (ENV_MCP_SCOPE, "project"),
            ]),
        );
        assert_eq!(cfg.port_override, Some((45901, McpPortSource::Env)));
        assert!(cfg.autostart);
        assert_eq!(cfg.autostart_scope, SessionScope::Project);
        assert!(cfg.warnings.is_empty());
    }

    #[test]
    fn cli_flags_override_env_vars_in_both_space_and_equals_forms() {
        let args = vec![
            "--other".to_string(),
            "--mcp-port".to_string(),
            "46100".to_string(),
            "--mcp-autostart=1".to_string(),
            "--mcp-scope=settings".to_string(),
        ];
        let cfg = parse_startup_config_from(
            &args,
            env_lookup(&[
                (ENV_MCP_PORT, "45901"),
                (ENV_MCP_AUTOSTART, "0"),
                (ENV_MCP_SCOPE, "read"),
            ]),
        );
        assert_eq!(cfg.port_override, Some((46100, McpPortSource::Cli)));
        assert!(cfg.autostart);
        assert_eq!(cfg.autostart_scope, SessionScope::Settings);
        assert!(cfg.warnings.is_empty());

        let args2 = vec![
            "--mcp-port=46200".to_string(),
            "--mcp-autostart".to_string(),
            "--mcp-scope".to_string(),
            "project".to_string(),
        ];
        let cfg2 = parse_startup_config_from(&args2, env_lookup(&[]));
        assert_eq!(cfg2.port_override, Some((46200, McpPortSource::Cli)));
        assert!(cfg2.autostart);
        assert_eq!(cfg2.autostart_scope, SessionScope::Project);
        assert!(cfg2.warnings.is_empty());
    }

    #[test]
    fn auto_and_full_scopes_are_accepted_while_unknown_scopes_fail_closed() {
        for (raw, expected) in [("auto", SessionScope::Auto), ("full", SessionScope::Full)] {
            let args = vec!["--mcp-autostart".to_string(), format!("--mcp-scope={raw}")];
            let cfg = parse_startup_config_from(&args, env_lookup(&[]));
            assert!(cfg.autostart, "scope={raw} must allow autostart");
            assert_eq!(cfg.autostart_scope, expected);
            assert!(cfg.warnings.is_empty());
        }

        for bad_scope in ["admin", "superuser", ""] {
            let args = vec![
                "--mcp-autostart".to_string(),
                format!("--mcp-scope={bad_scope}"),
            ];
            let cfg = parse_startup_config_from(&args, env_lookup(&[]));
            assert!(!cfg.autostart, "scope={bad_scope} must fail-closed");
            assert_eq!(cfg.autostart_scope, SessionScope::Read);
            assert!(!cfg.warnings.is_empty());
        }

        let missing_scope = vec!["--mcp-autostart".to_string(), "--mcp-scope".to_string()];
        let cfg_missing = parse_startup_config_from(&missing_scope, env_lookup(&[]));
        assert!(!cfg_missing.autostart);
        assert!(!cfg_missing.warnings.is_empty());
    }

    #[test]
    fn invalid_ports_and_booleans_emit_warnings_without_panicking() {
        let args = vec![
            "--mcp-port=80".to_string(),
            "--mcp-autostart=maybe".to_string(),
            "--mcp-port".to_string(),
        ];
        let cfg = parse_startup_config_from(
            &args,
            env_lookup(&[
                (ENV_MCP_PORT, "not-a-port"),
                (ENV_MCP_AUTOSTART, "invalid"),
                (ENV_MCP_SCOPE, "bogus"),
            ]),
        );
        assert_eq!(cfg.port_override, None);
        assert!(!cfg.autostart);
        assert!(cfg.warnings.len() >= 5, "warnings={:?}", cfg.warnings);

        // Space-separated invalid port & unknown scope, plus valid CLI scope recovering from rejected env scope
        let args_bad_space = vec![
            "--mcp-port".to_string(),
            "99999".to_string(),
            "--mcp-scope".to_string(),
            "bogus".to_string(),
            "--mcp-autostart=false".to_string(),
        ];
        let cfg_bad_space = parse_startup_config_from(&args_bad_space, env_lookup(&[]));
        assert_eq!(cfg_bad_space.port_override, None);
        assert!(!cfg_bad_space.autostart);
        assert_eq!(cfg_bad_space.warnings.len(), 2);

        let args_recover = vec![
            "--mcp-autostart".to_string(),
            "--mcp-scope".to_string(),
            "auto".to_string(),
        ];
        let cfg_recover =
            parse_startup_config_from(&args_recover, env_lookup(&[(ENV_MCP_SCOPE, "bogus")]));
        assert!(cfg_recover.autostart);
        assert_eq!(cfg_recover.autostart_scope, SessionScope::Auto);

        // Exercise from_process() entrypoint safely without mutating global env
        let _proc_cfg = McpStartupConfig::from_process();
    }
}
