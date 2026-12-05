//! Antigravity `mcp_config.json` 原子写入与 Token 轮换同步辅助模块。

use serde_json::{Value, json};
use std::path::Path;

use super::{AntigravityMcpConfigWriteResult, acl, build_token_status, session};

/// 原子更新 Antigravity `mcp_config.json`（保留其余 top-level 键与其它 `mcpServers` 条目）。
pub fn write_antigravity_mcp_config_to_path(
    home_root: &Path,
    config_path: &Path,
    port: u16,
    profile: session::ToolProfile,
    token: &str,
) -> Result<AntigravityMcpConfigWriteResult, String> {
    let trimmed_token = token.trim();
    if trimmed_token.is_empty() {
        return Err("MCP bearer token is empty; refusing to write Antigravity config".to_string());
    }
    let endpoint = format!("http://127.0.0.1:{port}/mcp?profile={}", profile.as_str());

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
    servers_obj.insert(
        "niko-buddy".to_string(),
        json!({
            "serverUrl": endpoint,
            "headers": {
                "Authorization": format!("Bearer {trimmed_token}"),
            },
            "timeoutSeconds": 600,
        }),
    );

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
    Ok(AntigravityMcpConfigWriteResult {
        config_path: clean_path,
        server_name: "niko-buddy".to_string(),
        endpoint,
        profile: profile.as_str().to_string(),
        token_status: build_token_status(Some(trimmed_token)),
    })
}

/// 若已存在包含 `mcpServers.niko-buddy` 的 `mcp_config.json`，按新 token 原位同步（保留既有 profile）。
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
    let Some(entry) = root_doc
        .get("mcpServers")
        .and_then(Value::as_object)
        .and_then(|servers| servers.get("niko-buddy"))
    else {
        return Ok(false);
    };

    let profile = entry
        .get("serverUrl")
        .and_then(Value::as_str)
        .map(extract_profile_from_server_url)
        .unwrap_or(session::ToolProfile::WriterSub);
    write_antigravity_mcp_config_to_path(home_root, config_path, port, profile, token)?;
    Ok(true)
}

/// 供 `mcp_server_rotate_token` 在异步任务中同步用户默认 Antigravity `mcp_config.json`。
pub(super) async fn sync_default_antigravity_mcp_config_after_rotation(port: u16, token: String) {
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::panic_guard::run_guarded("sync_mcp_config_after_rotation", || {
            let Some(home) = crate::commands::local_cli_config::resolve_home_dir() else {
                return Ok(false);
            };
            let config_path = home.join(".gemini").join("config").join("mcp_config.json");
            sync_existing_mcp_config_token(&home, &config_path, port, &token)
        })
    })
    .await;

    match result {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            log::warn!("mcp_server_rotate_token failed to sync mcp_config.json: {err}");
        }
        Err(err) => {
            log::warn!("mcp_server_rotate_token sync task join error: {err}");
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

fn extract_profile_from_server_url(server_url: &str) -> session::ToolProfile {
    let Some((_, query)) = server_url.split_once('?') else {
        return session::ToolProfile::WriterSub;
    };
    for pair in query.split('&') {
        if let Some(raw_profile) = pair.strip_prefix("profile=") {
            if let Some(parsed) = session::ToolProfile::parse(raw_profile) {
                return parsed;
            }
        }
    }
    session::ToolProfile::WriterSub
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
}
