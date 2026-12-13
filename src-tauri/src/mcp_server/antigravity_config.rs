//! Antigravity `mcp_config.json` 原子写入与 Token 轮换同步辅助模块。

use serde_json::{json, Value};
use std::path::Path;

use super::{acl, build_token_status, session, AntigravityMcpConfigWriteResult};

const MANAGED_MCP_SERVER_NAMES: [&str; 3] =
    ["niko-buddy", "niko-buddy-writer", "niko-buddy-reviewer"];

fn build_antigravity_server_entry(
    port: u16,
    profile: session::ToolProfile,
    trimmed_token: &str,
) -> (String, Value) {
    let endpoint = format!("http://127.0.0.1:{port}/mcp?profile={}", profile.as_str());
    let entry = json!({
        "serverUrl": endpoint,
        "headers": {
            "Authorization": format!("Bearer {trimmed_token}"),
        },
        "timeoutSeconds": 600,
    });
    (endpoint, entry)
}

fn write_antigravity_mcp_entries_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    entries: &[(&str, session::ToolProfile)],
    remove_server_names: &[&str],
    token: &str,
) -> Result<(String, String), String> {
    let trimmed_token = token.trim();
    if trimmed_token.is_empty() {
        return Err("MCP bearer token is empty; refusing to write Antigravity config".to_string());
    }

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    if let Some(parent) = config_path.parent() {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, parent)?;
        std::fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed to create Antigravity config directory '{}': {e}",
                parent.display()
            )
        })?;
    }
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;

    let mut root_doc = read_existing_config_or_empty(config_path)?;
    let root_obj = root_doc.as_object_mut().ok_or_else(|| {
        format!(
            "Existing Antigravity mcp_config.json '{}' root must be a JSON object (refusing to overwrite)",
            config_path.display()
        )
    })?;
    let servers_val = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| json!({}));
    let servers_obj = servers_val.as_object_mut().ok_or_else(|| {
        format!(
            "Existing Antigravity mcp_config.json '{}' `mcpServers` field must be a JSON object (refusing to overwrite)",
            config_path.display()
        )
    })?;

    for removed in remove_server_names {
        servers_obj.remove(*removed);
    }

    let mut primary_endpoint = String::new();
    for (server_name, profile) in entries {
        let (endpoint, entry) = build_antigravity_server_entry(port, *profile, trimmed_token);
        if primary_endpoint.is_empty() {
            primary_endpoint = endpoint;
        }
        servers_obj.insert((*server_name).to_string(), entry);
    }

    let mut serialized = serde_json::to_string_pretty(&root_doc)
        .map_err(|e| format!("Failed to serialize Antigravity mcp_config.json: {e}"))?;
    serialized.push('\n');
    crate::commands::fs::write_atomic_physical_bytes(config_path, serialized.as_bytes())?;
    acl::restrict_file_to_current_user(config_path)?;

    let raw_display = config_path.to_string_lossy();
    let clean_path = raw_display
        .strip_prefix(r"\\?\")
        .unwrap_or(&raw_display)
        .to_string();
    Ok((clean_path, primary_endpoint))
}

/// 原子更新 Antigravity `mcp_config.json`（单配置模式：移除旧双配置受管条目，保留其余 top-level 键与其它第三方 `mcpServers`）。
pub fn write_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    profile: session::ToolProfile,
    token: &str,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let trimmed_token = token.trim();
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[("niko-buddy", profile)],
        &["niko-buddy-writer", "niko-buddy-reviewer"],
        trimmed_token,
    )?;
    Ok(AntigravityMcpConfigWriteResult {
        config_path: clean_path,
        server_name: "niko-buddy".to_string(),
        endpoint,
        profile: profile.as_str().to_string(),
        token_status: build_token_status(Some(trimmed_token)),
    })
}

/// 原子写入推荐双 Profile 配置：`niko-buddy-writer`（writer-sub）+ `niko-buddy-reviewer`（reviewer），
/// 同时清理既有单配置受管条目 `niko-buddy` 以保证写作/审校角色隔离与后续 Token 轮换无冲突。
pub fn write_dual_profile_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    token: &str,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let trimmed_token = token.trim();
    let (clean_path, endpoint) = write_antigravity_mcp_entries_to_path(
        home_root,
        config_path,
        port,
        &[
            ("niko-buddy-writer", session::ToolProfile::WriterSub),
            ("niko-buddy-reviewer", session::ToolProfile::Reviewer),
        ],
        &["niko-buddy"],
        trimmed_token,
    )?;
    Ok(AntigravityMcpConfigWriteResult {
        config_path: clean_path,
        server_name: "niko-buddy-writer + niko-buddy-reviewer".to_string(),
        endpoint,
        profile: "dual-writer-reviewer".to_string(),
        token_status: build_token_status(Some(trimmed_token)),
    })
}

/// 若已存在受管 Niko Buddy MCP 条目（`niko-buddy` / `niko-buddy-writer` / `niko-buddy-reviewer`），
/// 按新 token 原位同步并严格保留各条目既有 profile（任一条目 profile 非法时 fail-closed 不落盘）。
pub fn sync_existing_mcp_config_token(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    token: &str,
) -> Result<bool, String> {
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(home_root, config_path)?;
    match std::fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    config_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file at '{}', refusing to overwrite",
                    config_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "Failed to inspect Antigravity mcp_config.json '{}': {e}",
                config_path.display()
            ));
        }
    }

    let root_doc = read_existing_config_or_empty(config_path)?;
    let Some(servers) = root_doc.get("mcpServers").and_then(Value::as_object) else {
        return Ok(false);
    };

    let mut to_sync: Vec<(&str, session::ToolProfile)> = Vec::new();
    for server_name in MANAGED_MCP_SERVER_NAMES {
        if let Some(entry) = servers.get(server_name) {
            let profile = resolve_existing_entry_profile(server_name, entry)?;
            to_sync.push((server_name, profile));
        }
    }
    if to_sync.is_empty() {
        return Ok(false);
    }

    write_antigravity_mcp_entries_to_path(home_root, config_path, port, &to_sync, &[], token)?;
    Ok(true)
}

/// 供 `mcp_server_rotate_token` 在异步任务中同步用户默认 Antigravity `mcp_config.json`。
/// 失败时返回 `Err` 供调用方向上透传告警，避免静默吞错导致 IDE 仍持有旧 Token（DEF-W2-076）。
pub(super) async fn sync_default_antigravity_mcp_config_after_rotation(
    port: u16,
    token: String,
) -> Result<bool, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::panic_guard::run_guarded("sync_mcp_config_after_rotation", || {
            let home = crate::commands::local_cli_config::resolve_home_dir().ok_or_else(|| {
                "Unable to resolve user home directory while syncing Antigravity mcp_config.json"
                    .to_string()
            })?;
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            sync_existing_mcp_config_token(&home, &config_path, port, &token)
        })
    })
    .await;

    match result {
        Ok(Ok(synced)) => Ok(synced),
        Ok(Err(err)) => {
            log::warn!("mcp_server_rotate_token failed to sync mcp_config.json: {err}");
            Err(err)
        }
        Err(err) => {
            let msg = format!("mcp_server_rotate_token sync task join error: {err}");
            log::warn!("{msg}");
            Err(msg)
        }
    }
}

fn read_existing_config_or_empty(config_path: &Path) -> Result<Value, String> {
    match std::fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Symlink or reparse point rejected: {}",
                    config_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Expected regular file at '{}', refusing to overwrite",
                    config_path.display()
                ));
            }
            let raw = std::fs::read_to_string(config_path).map_err(|e| {
                format!(
                    "Failed to read existing Antigravity mcp_config.json '{}': {e}",
                    config_path.display()
                )
            })?;
            if raw.trim().is_empty() {
                Ok(json!({}))
            } else {
                serde_json::from_str(&raw).map_err(|e| {
                    format!(
                        "Existing Antigravity mcp_config.json '{}' is malformed JSON (refusing to overwrite): {e}",
                        config_path.display()
                    )
                })
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!(
            "Failed to inspect Antigravity mcp_config.json '{}': {e}",
            config_path.display()
        )),
    }
}

fn extract_profile_from_headers(
    server_name: &str,
    entry: &Value,
) -> Result<Option<session::ToolProfile>, String> {
    let Some(headers_val) = entry.get("headers") else {
        return Ok(None);
    };
    if headers_val.is_null() {
        return Ok(None);
    }
    let headers_obj = headers_val.as_object().ok_or_else(|| {
        format!(
            "Existing `mcpServers.{server_name}.headers` must be a JSON object (refusing to overwrite)"
        )
    })?;
    let mut found: Option<session::ToolProfile> = None;
    for (key, value) in headers_obj {
        if key.eq_ignore_ascii_case("x-niko-profile") {
            if found.is_some() {
                return Err(format!(
                    "Duplicate `X-Niko-Profile` header in existing `mcpServers.{server_name}` config (refusing to overwrite)"
                ));
            }
            let raw = value.as_str().ok_or_else(|| {
                format!(
                    "Non-string `X-Niko-Profile` header in existing `mcpServers.{server_name}` config (refusing to overwrite)"
                )
            })?;
            let parsed = session::ToolProfile::parse(raw).ok_or_else(|| {
                format!(
                    "Unknown MCP tool profile `{raw}` in `mcpServers.{server_name}.headers[\"X-Niko-Profile\"]` (refusing to overwrite)"
                )
            })?;
            found = Some(parsed);
        }
    }
    Ok(found)
}

fn extract_profile_from_server_url(
    server_name: &str,
    server_url: &str,
) -> Result<Option<session::ToolProfile>, String> {
    let without_fragment = server_url.split('#').next().unwrap_or(server_url);
    let Some((_, query)) = without_fragment.split_once('?') else {
        return Ok(None);
    };
    let mut found: Option<session::ToolProfile> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, val_opt) = match pair.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (pair, None),
        };
        if key == "profile" {
            if found.is_some() {
                return Err(format!(
                    "Duplicate `profile` query parameter in existing `mcpServers.{server_name}.serverUrl` (refusing to overwrite)"
                ));
            }
            let raw_profile = val_opt.unwrap_or("");
            let parsed = session::ToolProfile::parse(raw_profile).ok_or_else(|| {
                format!(
                    "Unknown MCP tool profile `{raw_profile}` in `mcpServers.{server_name}.serverUrl` query (refusing to overwrite)"
                )
            })?;
            found = Some(parsed);
        }
    }
    Ok(found)
}

/// 严格解析既有受管 `mcpServers.<server_name>` 条目的 MCP Profile（DEF-W2-006）：
/// 优先读取 `headers["X-Niko-Profile"]`，其次剥离 `#fragment` 解析 `serverUrl` query；
/// 两端冲突、未知或均缺失时 fail-closed 拒绝覆写，绝不静默提权为 `WriterSub`。
fn resolve_existing_entry_profile(
    server_name: &str,
    entry: &Value,
) -> Result<session::ToolProfile, String> {
    if !entry.is_object() {
        return Err(format!(
            "Existing `mcpServers.{server_name}` entry must be a JSON object (refusing to overwrite)"
        ));
    }
    let header_profile = extract_profile_from_headers(server_name, entry)?;
    let url_profile = match entry.get("serverUrl") {
        None | Some(Value::Null) => None,
        Some(Value::String(url)) => extract_profile_from_server_url(server_name, url)?,
        Some(_) => {
            return Err(format!(
                "Existing `mcpServers.{server_name}.serverUrl` must be a string (refusing to overwrite)"
            ));
        }
    };

    match (header_profile, url_profile) {
        (Some(h), Some(u)) if h != u => Err(format!(
            "Conflicting MCP tool profile in existing `mcpServers.{server_name}` config: header `{}` vs serverUrl `{}` (refusing to overwrite)",
            h.as_str(),
            u.as_str()
        )),
        (Some(h), _) => Ok(h),
        (None, Some(u)) => Ok(u),
        (None, None) => Err(format!(
            "Missing MCP tool profile in existing `mcpServers.{server_name}` config (`headers[\"X-Niko-Profile\"]` and `serverUrl?profile=` are both absent; refusing to overwrite)"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_temp_home(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-agy-cfg-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sync_existing_mcp_config_token_skips_when_file_missing() {
        let home = new_temp_home("missing");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, "new_tok_123456")
            .expect("missing file should not error");
        assert!(!synced);
        assert!(!cfg.exists());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sync_existing_mcp_config_token_skips_when_niko_buddy_absent() {
        let home = new_temp_home("no-entry");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        let initial = r#"{"mcpServers":{"other":{"command":"npx"}}}"#;
        std::fs::write(&cfg, initial).unwrap();

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, "new_tok_123456")
            .expect("missing entry should return Ok(false)");
        assert!(!synced);
        assert_eq!(std::fs::read_to_string(&cfg).unwrap(), initial);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sync_existing_mcp_config_token_updates_token_preserving_profile_and_peers() {
        let home = new_temp_home("update");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        std::fs::write(
            &cfg,
            serde_json::to_string_pretty(&json!({
                "theme": "dark",
                "mcpServers": {
                    "other": { "command": "npx" },
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer",
                        "headers": { "Authorization": "Bearer old_tok_000000" },
                        "timeoutSeconds": 600
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, "rotated_tok_987654")
            .expect("sync should update existing entry");
        assert!(synced);

        let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(disk["theme"], "dark");
        assert_eq!(disk["mcpServers"]["other"]["command"], "npx");
        assert_eq!(
            disk["mcpServers"]["niko-buddy"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );
        assert_eq!(
            disk["mcpServers"]["niko-buddy"]["headers"]["Authorization"],
            "Bearer rotated_tok_987654"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn def_w2_006_sync_prefers_x_niko_profile_header_and_strips_url_fragment() {
        let home = new_temp_home("def-w2-006-header-fragment");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();

        // 场景 1：仅在 headers["X-Niko-Profile"] 指定只读 reviewer（URL 无 ?profile=）
        std::fs::write(
            &cfg,
            serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp",
                        "headers": {
                            "Authorization": "Bearer old_tok_000000",
                            "X-Niko-Profile": "reviewer"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, "new_tok_111111")
            .expect("header-only reviewer profile should sync without escalation");
        assert!(synced);
        let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(
            disk["mcpServers"]["niko-buddy"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );

        // 场景 2：serverUrl 带 #fragment 时剥离 fragment 后解析 reviewer，不回落 writer-sub
        std::fs::write(
            &cfg,
            serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer#section",
                        "headers": { "Authorization": "Bearer old_tok_000000" }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45871, "new_tok_222222")
            .expect("fragment-bearing reviewer URL should parse cleanly");
        assert!(synced);
        let disk: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(
            disk["mcpServers"]["niko-buddy"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn def_w2_006_sync_fails_closed_on_missing_unknown_or_conflicting_profile() {
        let home = new_temp_home("def-w2-006-fail-closed");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();

        let cases = [
            // 缺失 profile
            json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp",
                        "headers": { "Authorization": "Bearer old_tok_000000" }
                    }
                }
            }),
            // 未知 profile
            json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp?profile=unknown-role",
                        "headers": { "Authorization": "Bearer old_tok_000000" }
                    }
                }
            }),
            // header 与 URL 冲突（reviewer vs writer-sub）
            json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub",
                        "headers": {
                            "Authorization": "Bearer old_tok_000000",
                            "X-Niko-Profile": "reviewer"
                        }
                    }
                }
            }),
            // 重复 profile 参数
            json!({
                "mcpServers": {
                    "niko-buddy": {
                        "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer&profile=writer-sub",
                        "headers": { "Authorization": "Bearer old_tok_000000" }
                    }
                }
            }),
        ];

        for doc in cases {
            let serialized = serde_json::to_string_pretty(&doc).unwrap();
            std::fs::write(&cfg, &serialized).unwrap();
            let err = sync_existing_mcp_config_token(&home, &cfg, 45871, "rotated_secret_xyz")
                .expect_err("ambiguous or invalid profile must fail closed");
            assert!(
                !err.contains("rotated_secret_xyz"),
                "error message must never leak bearer token"
            );
            assert_eq!(
                std::fs::read_to_string(&cfg).unwrap(),
                serialized,
                "failed sync must leave existing config untouched"
            );
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn def_w2_076_sync_returns_error_on_malformed_config_without_leaking_token() {
        let home = new_temp_home("def-w2-076-corrupt");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        std::fs::write(&cfg, "{corrupt json").unwrap();

        let err = sync_existing_mcp_config_token(&home, &cfg, 45871, "super_secret_token_999")
            .expect_err("malformed mcp_config.json must return Err");
        assert!(err.contains("malformed JSON"));
        assert!(!err.contains("super_secret_token_999"));

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn write_dual_profile_antigravity_mcp_config_writes_writer_and_reviewer_and_preserves_other_servers(
    ) {
        let home = new_temp_home("dual-profile-write");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        std::fs::write(
            &cfg,
            r#"{"theme":"dark","mcpServers":{"other":{"command":"npx"},"niko-buddy":{"serverUrl":"http://127.0.0.1:45871/mcp"}}}"#,
        )
        .unwrap();

        let res = write_dual_profile_antigravity_mcp_config_to_path(
            &home,
            &cfg,
            45871,
            "dual_tok_abcdef123456",
        )
        .expect("dual profile write should succeed");
        assert_eq!(res.profile, "dual-writer-reviewer");
        assert_eq!(res.server_name, "niko-buddy-writer + niko-buddy-reviewer");
        assert_eq!(
            res.endpoint,
            "http://127.0.0.1:45871/mcp?profile=writer-sub"
        );
        // 绝不在序列化返回体中泄露明文 Token
        assert!(!serde_json::to_string(&res)
            .unwrap()
            .contains("dual_tok_abcdef123456"));

        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(parsed["theme"], "dark");
        assert_eq!(parsed["mcpServers"]["other"]["command"], "npx");
        // 旧单配置受管条目 `niko-buddy` 必须被清理，防止重复挂载或后续轮换被损坏条目阻断
        assert!(parsed["mcpServers"].get("niko-buddy").is_none());
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-writer"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=writer-sub"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-reviewer"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
            "Bearer dual_tok_abcdef123456"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
            "Bearer dual_tok_abcdef123456"
        );

        // 切回单配置时应自动清理双配置条目，并继续保留第三方服务
        write_antigravity_mcp_config_to_path(
            &home,
            &cfg,
            45871,
            session::ToolProfile::Reviewer,
            "single_tok_xyz987654",
        )
        .expect("switch back to single profile should succeed");
        let switched: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(switched["mcpServers"]["other"]["command"], "npx");
        assert!(switched["mcpServers"].get("niko-buddy-writer").is_none());
        assert!(switched["mcpServers"].get("niko-buddy-reviewer").is_none());
        assert_eq!(
            switched["mcpServers"]["niko-buddy"]["serverUrl"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sync_existing_mcp_config_token_fails_closed_on_invalid_dual_entry_and_names_offending_key() {
        let home = new_temp_home("dual-profile-fail-closed");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        let original = r#"{
  "mcpServers": {
    "niko-buddy-writer": {
      "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub",
      "headers": { "Authorization": "Bearer old_tok_111" }
    },
    "niko-buddy-reviewer": {
      "serverUrl": "http://127.0.0.1:45871/mcp",
      "headers": { "Authorization": "Bearer old_tok_111" }
    }
  }
}"#;
        std::fs::write(&cfg, original).unwrap();

        let err = sync_existing_mcp_config_token(&home, &cfg, 45872, "secret_new_tok_777")
            .expect_err("missing profile on reviewer entry must fail closed");
        assert!(err.contains("mcpServers.niko-buddy-reviewer"));
        assert!(!err.contains("secret_new_tok_777"));
        // 整文件原子 fail-closed：未发生部分写入
        assert_eq!(std::fs::read_to_string(&cfg).unwrap(), original);

        // 非对象条目同样准确报键名且不覆写
        let non_obj = r#"{
  "mcpServers": {
    "niko-buddy-writer": {
      "serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub"
    },
    "niko-buddy-reviewer": "corrupt-string"
  }
}"#;
        std::fs::write(&cfg, non_obj).unwrap();
        let err2 = sync_existing_mcp_config_token(&home, &cfg, 45872, "secret_new_tok_888")
            .expect_err("non-object reviewer entry must fail closed");
        assert!(err2.contains("mcpServers.niko-buddy-reviewer"));
        assert!(!err2.contains("secret_new_tok_888"));
        assert_eq!(std::fs::read_to_string(&cfg).unwrap(), non_obj);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sync_existing_mcp_config_token_rotates_dual_profile_entries_in_place() {
        let home = new_temp_home("dual-profile-rotate");
        let cfg = home.join(".gemini").join("config").join("mcp_config.json");
        write_dual_profile_antigravity_mcp_config_to_path(&home, &cfg, 45871, "old_dual_tok_000")
            .unwrap();

        let synced = sync_existing_mcp_config_token(&home, &cfg, 45872, "new_dual_tok_999")
            .expect("dual profile token rotation sync should succeed");
        assert!(synced);

        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-writer"]["serverUrl"],
            "http://127.0.0.1:45872/mcp?profile=writer-sub"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-reviewer"]["serverUrl"],
            "http://127.0.0.1:45872/mcp?profile=reviewer"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-writer"]["headers"]["Authorization"],
            "Bearer new_dual_tok_999"
        );
        assert_eq!(
            parsed["mcpServers"]["niko-buddy-reviewer"]["headers"]["Authorization"],
            "Bearer new_dual_tok_999"
        );

        let _ = std::fs::remove_dir_all(&home);
    }
}
