// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::HashMap;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-mcp-reg-w3b-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sample_entry(hash: &str, command: &str) -> McpStdioRegisteredEntry {
    McpStdioRegisteredEntry {
        tuple_sha256: hash.to_string(),
        command: command.to_string(),
        program: "/bin/stub".to_string(),
        args: vec!["--arg".to_string()],
        cwd: None,
        env_keys: vec![],
        registered_at: "2026-01-01T00:00:00Z".to_string(),
    }
}

#[test]
fn cache_miss_upsert_and_unregister_by_hash_roundtrip() {
    let dir = TempDirGuard::new("roundtrip");
    let reg_path = dir.path().join("registry.json");

    let e1 = sample_entry("hash-one", "cmd-one");
    let e2 = sample_entry("hash-two", "cmd-two");
    upsert_registry_entry(&reg_path, e1).expect("upsert e1");
    upsert_registry_entry(&reg_path, e2).expect("upsert e2");
    assert!(is_tuple_registered(&reg_path, "hash-one").unwrap());
    assert!(is_tuple_registered(&reg_path, "hash-two").unwrap());

    // Rewrite with different length/mtime to force cache miss branch.
    let raw = serde_json::json!({
        "version": MCP_STDIO_REGISTRY_VERSION,
        "entries": [sample_entry("hash-replaced-longer-id", "cmd-three")]
    });
    std::fs::write(&reg_path, serde_json::to_string_pretty(&raw).unwrap()).unwrap();
    let loaded = load_registry_entries_locked(&reg_path).expect("reload after external write");
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].tuple_sha256, "hash-replaced-longer-id");

    // Unregister by explicit hash persists remaining entries.
    assert!(unregister_mcp_stdio_in_registry(
        &reg_path,
        Some("hash-replaced-longer-id".into()),
        None
    )
    .unwrap());
    assert!(list_registered_mcp_stdio(&reg_path).unwrap().is_empty());

    evict_registry_cache(&reg_path);
}

#[test]
fn prepare_mcp_registration_accepts_current_exe_and_temp_cwd() {
    let dir = TempDirGuard::new("prepare-ok");
    let exe = std::env::current_exe().expect("current_exe");
    let options = McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: Some(vec!["--version".to_string()]),
        cwd: Some(dir.path().to_string_lossy().into_owned()),
        env: Some(HashMap::new()),
    };
    let prepared = prepare_mcp_registration(&options).expect("prepare current_exe");
    assert_eq!(prepared.tuple_sha256.len(), 64);
    assert!(prepared.cwd.is_some());
}

#[cfg(unix)]
#[test]
fn load_and_save_registry_reject_symlink_paths() {
    let dir = TempDirGuard::new("symlink");
    let real_file = dir.path().join("real.json");
    std::fs::write(&real_file, r#"{"version":1,"entries":[]}"#).unwrap();
    let link_path = dir.path().join("link.json");
    std::os::unix::fs::symlink(&real_file, &link_path).expect("create symlink");

    let load_err = load_registry_entries_locked(&link_path).unwrap_err();
    assert!(
        load_err.contains("符号链接") || load_err.to_ascii_lowercase().contains("symlink"),
        "got: {load_err}"
    );

    let save_err = save_registry_entries_locked(&link_path, &[]).unwrap_err();
    assert!(
        save_err.contains("符号链接") || save_err.to_ascii_lowercase().contains("symlink"),
        "got: {save_err}"
    );
}
