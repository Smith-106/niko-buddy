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

#[test]
fn w3c4_save_upsert_unregister_enotdir_and_prepare_errors() {
    let dir = TempDirGuard::new("errors");

    // 1) Existing directory at registry_path causes save/upsert write error.
    let dir_as_reg = dir.path().join("dir-reg");
    std::fs::create_dir_all(&dir_as_reg).unwrap();
    assert!(save_registry_entries_locked(&dir_as_reg, &[]).is_err());
    assert!(upsert_registry_entry(&dir_as_reg, sample_entry("h-dir", "cmd")).is_err());

    // 2) ENOTDIR (regular file used as parent directory).
    let file_parent = dir.path().join("file-parent");
    std::fs::write(&file_parent, b"blocker").unwrap();
    let enotdir_reg = file_parent.join("registry.json");
    let e_save = save_registry_entries_locked(&enotdir_reg, &[]).unwrap_err();
    assert!(!e_save.is_empty(), "expected ENOTDIR error");
    #[cfg(unix)]
    {
        let e_reg = is_tuple_registered(&enotdir_reg, "h1").unwrap_err();
        assert!(!e_reg.is_empty(), "expected ENOTDIR error");
    }
    #[cfg(windows)]
    {
        assert!(!is_tuple_registered(&enotdir_reg, "h1").expect("windows maps path-not-found"));
    }
    let e_up = upsert_registry_entry(&enotdir_reg, sample_entry("h1", "cmd")).unwrap_err();
    assert!(!e_up.is_empty(), "expected ENOTDIR error");
    #[cfg(unix)]
    {
        let e_unreg =
            unregister_mcp_stdio_in_registry(&enotdir_reg, Some("h1".into()), None).unwrap_err();
        assert!(!e_unreg.is_empty(), "expected ENOTDIR error");
    }
    #[cfg(windows)]
    {
        assert!(
            !unregister_mcp_stdio_in_registry(&enotdir_reg, Some("h1".into()), None)
                .expect("windows maps path-not-found")
        );
    }

    // 3) prepare_mcp_registration rejects nonexistent command and protected .git cwd.
    let missing_opts = McpStdioSpawnOptions {
        command: "definitely-nonexistent-w3c4-mcp-bin".to_string(),
        args: None,
        cwd: None,
        env: None,
    };
    let err_missing = match prepare_mcp_registration(&missing_opts) {
        Err(e) => e,
        Ok(_) => panic!("nonexistent command must fail"),
    };
    assert!(!err_missing.is_empty());

    let _gate_serial = crate::agent_gate::gate_test_serial();
    let protected_dir = dir.path().join("QM");
    std::fs::create_dir_all(&protected_dir).unwrap();
    let exe = std::env::current_exe().expect("current_exe");
    let protected_opts = McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: None,
        cwd: Some(protected_dir.to_string_lossy().into_owned()),
        env: None,
    };
    let err_protected = match prepare_mcp_registration(&protected_opts) {
        Err(e) => e,
        Ok(_) => panic!("protected QM cwd must fail"),
    };
    assert!(err_protected.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));
}

#[tokio::test]
async fn w3c4_register_mcp_stdio_with_confirm_declined_and_accepted() {
    let dir = TempDirGuard::new("confirm");
    let reg_path = dir.path().join("registry.json");
    let exe = std::env::current_exe().expect("current_exe");
    let options = McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: Some(vec!["--version".to_string()]),
        cwd: Some(dir.path().to_string_lossy().into_owned()),
        env: None,
    };

    let mut decline =
        |_p: &PreparedMcpRegistration| -> ConfirmRegisterFuture<'_> { Box::pin(async { false }) };
    let err_declined = register_mcp_stdio_with_confirm(&reg_path, options.clone(), &mut decline)
        .await
        .expect_err("declined registration must fail");
    assert!(
        err_declined.contains("MCP_STDIO_REGISTER_DECLINED"),
        "{err_declined}"
    );

    let mut accept =
        |_p: &PreparedMcpRegistration| -> ConfirmRegisterFuture<'_> { Box::pin(async { true }) };
    let entry = register_mcp_stdio_with_confirm(&reg_path, options, &mut accept)
        .await
        .expect("accepted registration must succeed");
    assert!(is_tuple_registered(&reg_path, &entry.tuple_sha256).unwrap());
}

#[cfg(unix)]
#[test]
fn w3c4_unix_symlink_ancestor_and_readonly_dir_unregister_error() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreDirMode {
        dir: PathBuf,
        mode: u32,
    }
    impl Drop for RestoreDirMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(self.mode));
        }
    }

    let dir = TempDirGuard::new("unix-adv");
    let real_sub = dir.path().join("real");
    std::fs::create_dir_all(&real_sub).unwrap();
    let sym_sub = dir.path().join("sym");
    std::os::unix::fs::symlink(&real_sub, &sym_sub).expect("create dir symlink");
    let sym_reg = sym_sub.join("registry.json");
    assert!(load_registry_entries_locked(&sym_reg).is_err());
    assert!(save_registry_entries_locked(&sym_reg, &[]).is_err());

    // Readonly parent directory: probe denial first (skip cleanly when running as root).
    let ro_dir = dir.path().join("ro");
    std::fs::create_dir_all(&ro_dir).unwrap();
    let ro_reg = ro_dir.join("registry.json");
    upsert_registry_entry(&ro_reg, sample_entry("ro-hash", "cmd")).expect("seed entry");
    let orig_mode = std::fs::metadata(&ro_dir).unwrap().permissions().mode();
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let _restore = RestoreDirMode {
        dir: ro_dir.clone(),
        mode: orig_mode,
    };
    let probe = ro_dir.join("probe.tmp");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        return;
    }
    let err = unregister_mcp_stdio_in_registry(&ro_reg, Some("ro-hash".into()), None)
        .expect_err("unregister must fail in readonly directory");
    assert!(!err.is_empty());
}

#[test]
fn w3c5_registry_dir_conflict_and_protected_program_gate() {
    let dir = TempDirGuard::new("w3c5-dir-gate");

    // Existing directory at registry_path causes is_tuple_registered & unregister to propagate load error (L356, L527).
    let dir_as_reg = dir.path().join("reg-as-dir");
    std::fs::create_dir_all(&dir_as_reg).unwrap();
    assert!(is_tuple_registered(&dir_as_reg, "any-hash").is_err());
    assert!(unregister_mcp_stdio_in_registry(&dir_as_reg, Some("any-hash".into()), None).is_err());

    // Protected program inside QM/ hits check_resolved_program_gate on program path (L395).
    let _gate_serial = crate::agent_gate::gate_test_serial();
    let qm_dir = dir.path().join("QM");
    std::fs::create_dir_all(&qm_dir).unwrap();
    #[cfg(windows)]
    let prog = {
        let p = qm_dir.join("evil.cmd");
        std::fs::write(&p, "@echo off\r\n").unwrap();
        p
    };
    #[cfg(not(windows))]
    let prog = {
        use std::os::unix::fs::PermissionsExt;
        let p = qm_dir.join("evil.sh");
        std::fs::write(&p, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    let opts = McpStdioSpawnOptions {
        command: prog.to_string_lossy().into_owned(),
        args: None,
        cwd: None,
        env: None,
    };
    let err = match prepare_mcp_registration(&opts) {
        Err(e) => e,
        Ok(_) => panic!("protected QM executable must fail gate"),
    };
    assert!(err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));

    // On Unix, unreadable parent dir triggers metadata error (L255-256).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct RestoreMode {
            path: PathBuf,
            mode: u32,
        }
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(
                    &self.path,
                    std::fs::Permissions::from_mode(self.mode),
                );
            }
        }

        let no_exec = dir.path().join("no-exec");
        std::fs::create_dir_all(&no_exec).unwrap();
        let orig = std::fs::metadata(&no_exec).unwrap().permissions().mode();
        std::fs::set_permissions(&no_exec, std::fs::Permissions::from_mode(0o000)).unwrap();
        let _restore = RestoreMode {
            path: no_exec.clone(),
            mode: orig,
        };
        let target = no_exec.join("registry.json");
        if std::fs::symlink_metadata(&target).is_err() {
            assert!(load_registry_entries_locked(&target).is_err());
        }
    }
}

#[test]
fn w3c6_registry_cache_eviction_and_parent_dir_traversal_errors() {
    let dir = TempDirGuard::new("w3c6-evict");
    // Fill cache past REGISTRY_CACHE_MAX_ENTRIES (16) to hit L53 victim eviction.
    for i in 0..=REGISTRY_CACHE_MAX_ENTRIES + 2 {
        let p = dir.path().join(format!("reg-{i}.json"));
        let entry = sample_entry(&format!("h-{i}"), "cmd");
        upsert_registry_entry(&p, entry).expect("seed registry");
        let loaded = load_registry_entries_locked(&p).expect("load seeded");
        assert_eq!(loaded.len(), 1);
    }
    // Rewrite one entry with same length/different mtime to exercise cache check branches cleanly.
    let p0 = dir.path().join("reg-0.json");
    assert!(load_registry_entries_locked(&p0).is_ok());

    // Parent traversal (`..`) hits assert_no_symlink_or_reparse_in_scope? at L238 & L302 cross-platform.
    let traversal = dir.path().join("sub").join("..").join("reg.json");
    assert!(load_registry_entries_locked(&traversal).is_err());
    assert!(save_registry_entries_locked(&traversal, &[]).is_err());
}

#[cfg(unix)]
#[test]
fn w3c6_unix_prepare_registration_canon_cwd_and_path_resolved_qm_gate() {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreEnv {
        key: &'static str,
        prev: Option<OsString>,
    }
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = TempDirGuard::new("w3c6-qm");
    let qm_dir = dir.path().join("QM");
    std::fs::create_dir_all(&qm_dir).expect("mkdir QM");
    let safe_link = dir.path().join("safe-cwd-link");
    std::os::unix::fs::symlink(&qm_dir, &safe_link).expect("symlink QM");

    // 1) L388: canonicalized cwd inside QM/ fails check_resolved_program_gate(&canon_dir)?.
    let exe = std::env::current_exe().expect("current_exe");
    let cwd_err = match prepare_mcp_registration(&McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: None,
        cwd: Some(safe_link.to_string_lossy().into_owned()),
        env: None,
    }) {
        Err(e) => e,
        Ok(_) => panic!("canonicalized QM cwd must fail gate"),
    };
    assert!(cwd_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));

    // 2) L395: PATH-resolved executable inside QM/ fails check_resolved_program_gate(&launch_spec.program)?.
    let qm_tool = qm_dir.join("w3c6-reg-qm.sh");
    std::fs::write(&qm_tool, "#!/bin/sh\nexit 0\n").expect("write qm tool");
    std::fs::set_permissions(&qm_tool, std::fs::Permissions::from_mode(0o755))
        .expect("chmod qm tool");
    let _r_path = RestoreEnv {
        key: "PATH",
        prev: std::env::var_os("PATH"),
    };
    let mut joined = vec![qm_dir];
    joined.extend(std::env::split_paths(
        &crate::tauri_test_harness::minimal_system_path_for_test(),
    ));
    std::env::set_var("PATH", std::env::join_paths(joined).expect("join PATH"));
    let prog_err = match prepare_mcp_registration(&McpStdioSpawnOptions {
        command: "w3c6-reg-qm.sh".to_string(),
        args: None,
        cwd: None,
        env: None,
    }) {
        Err(e) => e,
        Ok(_) => panic!("PATH-resolved QM tool must fail gate"),
    };
    assert!(prog_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));
}

#[test]
fn w3c7_registry_formats_unregister_fallback_dialog_and_safe_env() {
    let dir = TempDirGuard::new("w3c7-formats");
    let reg_path = dir.path().join("registry.json");

    // Empty/whitespace file stores empty cache entry.
    std::fs::write(&reg_path, "   \n").expect("write empty");
    assert!(load_registry_entries_locked(&reg_path).unwrap().is_empty());

    // Legacy array JSON format loads cleanly.
    let legacy = vec![sample_entry("legacy-hash-1", "missing-w3c7-cmd")];
    std::fs::write(&reg_path, serde_json::to_string(&legacy).unwrap()).expect("write legacy");
    let loaded = load_registry_entries_locked(&reg_path).expect("load legacy");
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].tuple_sha256, "legacy-hash-1");

    // Malformed JSON evicts cache and returns parse error.
    std::fs::write(&reg_path, "{bad json").expect("write malformed");
    assert!(load_registry_entries_locked(&reg_path).is_err());

    // Unregister errors when neither hash nor options is provided.
    assert!(unregister_mcp_stdio_in_registry(&reg_path, None, None).is_err());

    // Empty registry unregister returns Ok(false).
    let empty_reg = dir.path().join("empty.json");
    assert!(!unregister_mcp_stdio_in_registry(&empty_reg, Some("x".into()), None).unwrap());

    // Non-matching hash returns Ok(false); fallback options matcher matches unresolved command.
    let fallback_entry = McpStdioRegisteredEntry {
        tuple_sha256: "fallback-hash-w3c7".to_string(),
        command: "unresolved-w3c7-bin".to_string(),
        program: "unresolved-w3c7-bin".to_string(),
        args: vec!["--flag".to_string()],
        cwd: None,
        env_keys: vec!["CUSTOM_KEY".to_string()],
        registered_at: "2026-01-01T00:00:00Z".to_string(),
    };
    let fallback_reg = dir.path().join("fallback.json");
    upsert_registry_entry(&fallback_reg, fallback_entry).expect("upsert fallback");
    assert!(!unregister_mcp_stdio_in_registry(&fallback_reg, Some("nope".into()), None).unwrap());
    let mut env = HashMap::new();
    env.insert("CUSTOM_KEY".to_string(), "val".to_string());
    let opts = McpStdioSpawnOptions {
        command: "unresolved-w3c7-bin".to_string(),
        args: Some(vec!["--flag".to_string()]),
        cwd: None,
        env: Some(env),
    };
    assert!(unregister_mcp_stdio_in_registry(&fallback_reg, None, Some(opts)).unwrap());
    assert!(list_registered_mcp_stdio(&fallback_reg).unwrap().is_empty());

    // Dialog formatting covers non-empty args/cwd/env_keys and short hash (<12 chars).
    let prepared = PreparedMcpRegistration {
        tuple_sha256: "short".to_string(),
        command: "srv".to_string(),
        program: "/bin/srv".to_string(),
        args: vec!["--a".to_string(), "--b".to_string()],
        cwd: Some("/work".to_string()),
        env_keys: vec!["FOO".to_string(), "BAR".to_string()],
    };
    let msg = format_register_dialog_message(&prepared);
    assert!(msg.contains("--a --b") && msg.contains("/work") && msg.contains("FOO, BAR"));
    assert!(msg.contains("short"));

    // collect_safe_inherited_env_from filters case-insensitively.
    let filtered = collect_safe_inherited_env_from(
        vec![
            ("path".to_string(), "/usr/bin".to_string()),
            ("LD_PRELOAD".to_string(), "/evil.so".to_string()),
            ("OPENAI_API_KEY".to_string(), "sk-secret".to_string()),
            ("LANG".to_string(), "C".to_string()),
        ]
        .into_iter(),
    );
    assert_eq!(filtered.len(), 2);

    evict_registry_cache(&reg_path);
}

#[test]
fn w3c9_registry_cache_miss_on_same_length_bumped_mtime() {
    let dir = TempDirGuard::new("w3c9-mtime");
    let reg_path = dir.path().join("registry.json");

    let body_a = serde_json::to_string_pretty(&serde_json::json!({
        "version": MCP_STDIO_REGISTRY_VERSION,
        "entries": [sample_entry("hash-aaaa", "cmd-a")]
    }))
    .expect("serialize body_a");
    let body_b = serde_json::to_string_pretty(&serde_json::json!({
        "version": MCP_STDIO_REGISTRY_VERSION,
        "entries": [sample_entry("hash-bbbb", "cmd-b")]
    }))
    .expect("serialize body_b");
    assert_eq!(body_a.len(), body_b.len());

    std::fs::write(&reg_path, &body_a).expect("write body_a");
    let first = load_registry_entries_locked(&reg_path).expect("load body_a");
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].tuple_sha256, "hash-aaaa");
    let mtime_a = std::fs::symlink_metadata(&reg_path)
        .expect("meta a")
        .modified()
        .expect("mtime a");

    std::fs::write(&reg_path, &body_b).expect("write body_b");
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(&reg_path)
        .expect("open body_b");
    f.set_modified(mtime_a + std::time::Duration::from_secs(2))
        .expect("bump mtime");
    drop(f);

    let second = load_registry_entries_locked(&reg_path).expect("reload body_b");
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].tuple_sha256, "hash-bbbb");
    evict_registry_cache(&reg_path);
}

#[cfg(windows)]
#[test]
fn w3c9_windows_prepare_registration_path_resolved_qm_gate() {
    struct RestoreEnv {
        key: &'static str,
        prev: Option<std::ffi::OsString>,
    }
    impl Drop for RestoreEnv {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var(self.key, v),
                None => std::env::remove_var(self.key),
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = TempDirGuard::new("w3c9-win-qm");
    let qm_dir = dir.path().join("QM");
    std::fs::create_dir_all(&qm_dir).expect("mkdir QM");

    // 1) L388-389: canonicalized cwd inside QM/ when Windows allows symlink_dir.
    let safe_link = dir.path().join("safe-cwd-link");
    if std::os::windows::fs::symlink_dir(&qm_dir, &safe_link).is_ok() {
        let exe = std::env::current_exe().expect("current_exe");
        let cwd_err = match prepare_mcp_registration(&McpStdioSpawnOptions {
            command: exe.to_string_lossy().into_owned(),
            args: None,
            cwd: Some(safe_link.to_string_lossy().into_owned()),
            env: None,
        }) {
            Err(e) => e,
            Ok(_) => panic!("canonicalized QM cwd must fail gate"),
        };
        assert!(cwd_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));
    }

    // 2) L395: PATH-resolved bare executable inside QM/ fails check_resolved_program_gate(&launch_spec.program)?.
    let qm_tool = qm_dir.join("w3c9-reg-qm.exe");
    std::fs::write(&qm_tool, b"not-a-valid-pe").expect("write qm tool");
    let _r_path = RestoreEnv {
        key: "PATH",
        prev: std::env::var_os("PATH"),
    };
    let mut joined = vec![qm_dir];
    if let Some(existing) = std::env::var_os("PATH") {
        joined.extend(std::env::split_paths(&existing));
    }
    std::env::set_var("PATH", std::env::join_paths(joined).expect("join PATH"));
    let prog_err = match prepare_mcp_registration(&McpStdioSpawnOptions {
        command: "w3c9-reg-qm.exe".to_string(),
        args: None,
        cwd: None,
        env: None,
    }) {
        Err(e) => e,
        Ok(_) => panic!("PATH-resolved QM tool must fail gate"),
    };
    assert!(prog_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX));
}

#[tokio::test]
async fn w4_registry_shim_hash_exact_unregister_and_inner_entrypoints() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = TempDirGuard::new("w4-reg");

    // 1) compute_mcp_tuple_sha256 with Some(shim) differs from None.
    let env = BTreeMap::from([("KEY".to_string(), "VAL".to_string())]);
    let h_no_shim =
        compute_mcp_tuple_sha256("srv", "/bin/node", None, &["a.js".into()], None, &env);
    let h_shim = compute_mcp_tuple_sha256(
        "srv",
        "/bin/node",
        Some("/bin/srv.cmd"),
        &["a.js".into()],
        Some("/work"),
        &env,
    );
    assert_ne!(h_no_shim, h_shim);

    // 2) unregister_mcp_stdio_in_registry with resolvable executable hits exact_sha256 branch.
    let reg_path = dir.path().join("exact.json");
    let exe = std::env::current_exe().expect("current_exe");
    let opts = McpStdioSpawnOptions {
        command: exe.to_string_lossy().into_owned(),
        args: Some(vec!["--version".into()]),
        cwd: None,
        env: None,
    };
    let prepared = prepare_mcp_registration(&opts).expect("prepare current_exe");
    upsert_registry_entry(
        &reg_path,
        McpStdioRegisteredEntry {
            tuple_sha256: prepared.tuple_sha256,
            command: prepared.command,
            program: prepared.program,
            args: prepared.args,
            cwd: prepared.cwd,
            env_keys: prepared.env_keys,
            registered_at: "2026-01-01T00:00:00Z".into(),
        },
    )
    .expect("upsert exact");
    assert!(unregister_mcp_stdio_in_registry(&reg_path, None, Some(opts.clone())).unwrap());
    assert!(list_registered_mcp_stdio(&reg_path).unwrap().is_empty());

    // 3) Unix ENOTDIR load error when parent path is a regular file.
    #[cfg(unix)]
    {
        let blocker = dir.path().join("file-blocker");
        std::fs::write(&blocker, b"x").expect("write blocker");
        let enotdir_path = blocker.join("registry.json");
        assert!(load_registry_entries_locked(&enotdir_path).is_err());
    }

    // 4) mcp_stdio_registry_path_from & *_inner entrypoints (Err dir, Ok flow, and locked state).
    assert!(
        mcp_stdio_registry_path_from(Err(tauri::Error::Io(std::io::Error::other(
            "no config dir"
        ))))
        .is_err()
    );

    let cfg_dir = dir.path().join("cfg");
    let mut approve =
        |_prep: &PreparedMcpRegistration| -> ConfirmRegisterFuture<'_> { Box::pin(async { true }) };
    let reg = mcp_stdio_register_inner(Ok(cfg_dir.clone()), opts.clone(), &mut approve)
        .await
        .expect("register inner ok");
    let listed = mcp_stdio_list_registered_inner(Ok(cfg_dir.clone()))
        .await
        .expect("list inner ok");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].tuple_sha256, reg.tuple_sha256);
    assert!(
        mcp_stdio_unregister_inner(Ok(cfg_dir.clone()), Some(reg.tuple_sha256), None)
            .await
            .expect("unregister inner ok")
    );

    // Err app_config_dir propagates cleanly on all 3 *_inner entrypoints.
    assert!(mcp_stdio_register_inner(
        Err(tauri::Error::Io(std::io::Error::other("cfg"))),
        opts.clone(),
        &mut approve
    )
    .await
    .is_err());
    assert!(mcp_stdio_unregister_inner(
        Err(tauri::Error::Io(std::io::Error::other("cfg"))),
        Some("x".into()),
        None
    )
    .await
    .is_err());
    assert!(
        mcp_stdio_list_registered_inner(Err(tauri::Error::Io(std::io::Error::other("cfg"))))
            .await
            .is_err()
    );
}
