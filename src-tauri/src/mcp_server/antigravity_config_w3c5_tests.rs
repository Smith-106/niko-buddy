// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-agy-cfg-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn w3c5_sample_tokens(prefix: &str) -> auth::ProfileTokens {
    auth::ProfileTokens {
        writer_sub: format!("{prefix}_writer_sub_0123456789"),
        reviewer: format!("{prefix}_reviewer_0123456789"),
        architect: format!("{prefix}_architect_0123456789"),
        full_legacy: format!("{prefix}_full_legacy_0123456789"),
    }
}

#[test]
fn w3c5_dual_write_and_sync_propagate_invalid_token_errors() {
    let home = TempDirGuard::new("bad-tokens");
    let cfg = home
        .0
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).expect("mkdir cfg parent");
    std::fs::write(
        &cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "niko-buddy": {
                    "serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer",
                    "headers": { "Authorization": "Bearer old_tok_000000" }
                }
            }
        }))
        .unwrap(),
    )
    .expect("write cfg");

    let mut bad_tokens = w3c5_sample_tokens("w3c5_bad");
    bad_tokens.reviewer = "   ".to_string();

    // L136: write_dual_profile_antigravity_mcp_config_to_path propagates validation error
    assert!(
        write_dual_profile_antigravity_mcp_config_to_path(&home.0, &cfg, 45871, &bad_tokens)
            .is_err()
    );

    // L195: sync_existing_mcp_config_token propagates write_antigravity_mcp_entries_to_path error
    assert!(sync_existing_mcp_config_token(&home.0, &cfg, 45871, &bad_tokens).is_err());
}

#[cfg(unix)]
#[test]
fn w3c5_unix_sync_symlink_parent_and_readonly_atomic_write_error() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(std::path::PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let home = TempDirGuard::new("unix");
    let tokens = w3c5_sample_tokens("w3c5_unix");

    // L154: symlinked parent directory rejected by sync_existing_mcp_config_token
    let real_dir = home.0.join("real-cfg-dir");
    std::fs::create_dir_all(&real_dir).expect("mkdir real");
    let sym_dir = home.0.join("sym-cfg-dir");
    std::os::unix::fs::symlink(&real_dir, &sym_dir).expect("symlink dir");
    assert!(sync_existing_mcp_config_token(
        &home.0,
        &sym_dir.join("mcp_config.json"),
        45871,
        &tokens
    )
    .is_err());

    // L79: read-only parent dir allows reading existing config but blocks atomic temp write (non-root)
    let ro_dir = home.0.join("ro-cfg-dir");
    std::fs::create_dir_all(&ro_dir).expect("mkdir ro");
    let ro_cfg = ro_dir.join("mcp_config.json");
    std::fs::write(&ro_cfg, "{}").expect("write ro cfg");
    let orig_mode = std::fs::metadata(&ro_dir).unwrap().permissions().mode();
    let _restore = RestoreMode(ro_dir.clone(), orig_mode);
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = ro_dir.join("probe.tmp");
    if std::fs::write(&probe, b"p").is_err() {
        assert!(write_antigravity_mcp_config_to_path(
            &home.0,
            &ro_cfg,
            45871,
            session::ToolProfile::Reviewer,
            &tokens,
        )
        .is_err());
    } else {
        let _ = std::fs::remove_file(&probe);
    }
}
