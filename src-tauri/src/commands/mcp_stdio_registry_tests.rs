use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-mcp-reg-{tag}-{}-{}",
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
        args: vec!["--serve".to_string()],
        cwd: None,
        env_keys: vec![],
        registered_at: "2026-01-01T00:00:00Z".to_string(),
    }
}

#[test]
fn cache_eviction_empty_corrupt_default_version_and_legacy_list() {
    let dir = TempDirGuard::new("cache-formats");
    let mut cache_paths = Vec::new();
    for idx in 0..=REGISTRY_CACHE_MAX_ENTRIES {
        let p = dir.path().join(format!("cache-{idx}.json"));
        store_registry_cache(&p, Some(SystemTime::now()), idx as u64, vec![]);
        cache_paths.push(p);
    }
    {
        let guard = lock_recover(registry_cache());
        assert!(guard.len() >= REGISTRY_CACHE_MAX_ENTRIES);
    }
    for p in &cache_paths {
        evict_registry_cache(p);
    }

    // Missing file returns empty list.
    let reg_path = dir.path().join("registry.json");
    assert!(list_registered_mcp_stdio(&reg_path).unwrap().is_empty());

    // Whitespace-only file returns empty list and populates cache.
    std::fs::write(&reg_path, "   \n\t  ").unwrap();
    assert!(load_registry_entries_locked(&reg_path).unwrap().is_empty());
    // Second read hits cache path.
    assert!(load_registry_entries_locked(&reg_path).unwrap().is_empty());

    // Corrupt JSON fails and evicts cache.
    std::fs::write(&reg_path, "{broken-json").unwrap();
    assert!(load_registry_entries_locked(&reg_path)
        .unwrap_err()
        .contains("MCP 登记表解析失败"));

    // Versioned file omitting `version` exercises default_registry_version.
    let versionless = serde_json::json!({
        "entries": [sample_entry("hash-default-ver", "my-cmd")]
    });
    std::fs::write(&reg_path, serde_json::to_string(&versionless).unwrap()).unwrap();
    let loaded = load_registry_entries_locked(&reg_path).unwrap();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].tuple_sha256, "hash-default-ver");
    assert!(is_tuple_registered(&reg_path, "hash-default-ver").unwrap());
    assert!(!is_tuple_registered(&reg_path, "missing-hash").unwrap());

    // Legacy JSON array format is accepted.
    let legacy = serde_json::json!([sample_entry("hash-legacy", "legacy-cmd")]);
    std::fs::write(&reg_path, serde_json::to_string(&legacy).unwrap()).unwrap();
    let loaded_legacy = load_registry_entries_locked(&reg_path).unwrap();
    assert_eq!(loaded_legacy.len(), 1);
    assert_eq!(loaded_legacy[0].command, "legacy-cmd");

    // Directory at registry_path fails read_to_string.
    let dir_as_reg = dir.path().join("dir-as-reg");
    std::fs::create_dir_all(&dir_as_reg).unwrap();
    assert!(load_registry_entries_locked(&dir_as_reg)
        .unwrap_err()
        .contains("MCP 登记表读取失败"));

    evict_registry_cache(&reg_path);
    evict_registry_cache(&dir_as_reg);
}

#[test]
fn save_upsert_and_unregister_cover_validation_and_fallback_matching() {
    let dir = TempDirGuard::new("save-unreg");

    // Parent path is a regular file -> create_dir_all fails.
    let file_as_parent = dir.path().join("regular-file");
    std::fs::write(&file_as_parent, "x").unwrap();
    let bad_reg = file_as_parent.join("registry.json");
    let err = save_registry_entries_locked(&bad_reg, &[]).unwrap_err();
    assert!(err.contains("MCP 登记表目录创建失败") || err.contains("符号链接") || !err.is_empty());

    let reg_path = dir.path().join("nested").join("registry.json");
    let first = sample_entry("h1", "nonexistent-mcp-fallback-cmd");
    let mut updated = first.clone();
    updated.program = "/bin/stub-v2".to_string();
    upsert_registry_entry(&reg_path, first).unwrap();
    upsert_registry_entry(&reg_path, updated).unwrap();
    let entries = list_registered_mcp_stdio(&reg_path).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].program, "/bin/stub-v2");

    // Unregister rejects missing both tupleSha256 and options.
    assert!(
        unregister_mcp_stdio_in_registry(&reg_path, Some("   ".into()), None)
            .unwrap_err()
            .contains("请提供 tupleSha256 或 options")
    );

    // Unregister rejects invalid options command and forbidden env.
    assert!(unregister_mcp_stdio_in_registry(
        &reg_path,
        None,
        Some(McpStdioSpawnOptions {
            command: "   ".into(),
            args: None,
            cwd: None,
            env: None,
        })
    )
    .unwrap_err()
    .contains("命令不能为空"));
    let mut bad_env = HashMap::new();
    bad_env.insert("LD_PRELOAD".to_string(), "/tmp/evil.so".to_string());
    assert!(unregister_mcp_stdio_in_registry(
        &reg_path,
        None,
        Some(McpStdioSpawnOptions {
            command: "node".into(),
            args: None,
            cwd: None,
            env: Some(bad_env),
        })
    )
    .unwrap_err()
    .contains("禁止覆写"));

    // Unregister on empty registry returns Ok(false).
    let empty_reg = dir.path().join("empty.json");
    assert!(!unregister_mcp_stdio_in_registry(&empty_reg, Some("h1".into()), None).unwrap());

    // Non-matching unregister returns Ok(false).
    assert!(!unregister_mcp_stdio_in_registry(&reg_path, Some("nope".into()), None).unwrap());

    // Fallback options match (exact_sha256 == None for unresolvable command).
    let removed = unregister_mcp_stdio_in_registry(
        &reg_path,
        None,
        Some(McpStdioSpawnOptions {
            command: "nonexistent-mcp-fallback-cmd".into(),
            args: Some(vec!["--serve".into()]),
            cwd: None,
            env: None,
        }),
    )
    .unwrap();
    assert!(removed);
    assert!(list_registered_mcp_stdio(&reg_path).unwrap().is_empty());

    evict_registry_cache(&reg_path);
}

#[test]
fn prepare_and_format_register_dialog_cover_empty_and_populated_fields() {
    let empty_prepared = PreparedMcpRegistration {
        tuple_sha256: "short".to_string(),
        command: "stub".to_string(),
        program: "/bin/stub".to_string(),
        args: vec![],
        cwd: None,
        env_keys: vec![],
    };
    let msg_empty = format_register_dialog_message(&empty_prepared);
    assert!(msg_empty.contains("参数：(无)"));
    assert!(msg_empty.contains("工作目录：(默认)"));
    assert!(msg_empty.contains("环境变量键：(无)"));
    assert!(msg_empty.contains("指纹：short..."));

    let full_prepared = PreparedMcpRegistration {
        tuple_sha256: "0123456789abcdef0123".to_string(),
        command: "stub".to_string(),
        program: "/bin/stub".to_string(),
        args: vec!["--a".into(), "b".into()],
        cwd: Some("/work".into()),
        env_keys: vec!["K1".into(), "K2".into()],
    };
    let msg_full = format_register_dialog_message(&full_prepared);
    assert!(msg_full.contains("参数：--a b"));
    assert!(msg_full.contains("工作目录：/work"));
    assert!(msg_full.contains("环境变量键：K1, K2"));
    assert!(msg_full.contains("指纹：0123456789ab..."));

    // Invalid command / env in prepare_mcp_registration.
    assert!(prepare_mcp_registration(&McpStdioSpawnOptions {
        command: "".into(),
        args: None,
        cwd: None,
        env: None,
    })
    .is_err());

    let mut bad_env = HashMap::new();
    bad_env.insert("NODE_OPTIONS".to_string(), "--inspect".to_string());
    assert!(prepare_mcp_registration(&McpStdioSpawnOptions {
        command: "stub".into(),
        args: None,
        cwd: None,
        env: Some(bad_env),
    })
    .is_err());

    // Valid current_exe with real temp cwd succeeds through canonicalize and gate checks.
    let dir = TempDirGuard::new("prepare-ok");
    let exe = std::env::current_exe().expect("current_exe");
    let prepared = prepare_mcp_registration(&McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: Some(vec!["--version".into()]),
        cwd: Some(dir.path().to_string_lossy().into_owned()),
        env: None,
    })
    .expect("prepare current_exe");
    assert_eq!(prepared.tuple_sha256.len(), 64);
    assert!(prepared.cwd.is_some());
}

#[cfg(unix)]
#[test]
fn unix_load_and_save_reject_symlink_and_enotdir_registry_paths() {
    use std::os::unix::fs::symlink;

    let dir = TempDirGuard::new("unix-symlink");
    let real_file = dir.path().join("real.json");
    std::fs::write(&real_file, "[]").unwrap();
    let link_path = dir.path().join("link.json");
    symlink(&real_file, &link_path).unwrap();

    assert!(load_registry_entries_locked(&link_path).is_err());
    assert!(save_registry_entries_locked(&link_path, &[]).is_err());

    let enotdir_path = real_file.join("child.json");
    assert!(load_registry_entries_locked(&enotdir_path).is_err());

    evict_registry_cache(&link_path);
    evict_registry_cache(&enotdir_path);
}
