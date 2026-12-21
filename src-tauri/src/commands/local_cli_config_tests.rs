use super::*;

#[test]
fn reads_claude_model_from_settings_json() {
    let dir = create_temp_dir("niko-buddy-local-cli-config-test-claude");
    let claude_dir = dir.join(".claude");
    std::fs::create_dir_all(&claude_dir).unwrap();
    std::fs::write(
        claude_dir.join("settings.json"),
        r#"{"model":"haiku","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:15721"}}"#,
    )
    .unwrap();

    let config = read_claude_local_config(Some(&dir));
    assert_eq!(config.model.as_deref(), Some("haiku"));
}

#[test]
fn reads_codex_model_from_config_toml() {
    let dir = create_temp_dir("niko-buddy-local-cli-config-test-codex");
    let codex_dir = dir.join(".codex");
    std::fs::create_dir_all(&codex_dir).unwrap();
    std::fs::write(
        codex_dir.join("config.toml"),
        "model_provider = \"custom\"\nmodel = \"gpt-5.4\"\n",
    )
    .unwrap();

    let config = read_codex_local_config(Some(&dir));
    assert_eq!(config.model.as_deref(), Some("gpt-5.4"));
}

#[test]
fn current_environment_prefers_existing_proxy_values() {
    let _guard = env_mutex_lock();
    set_env_pair("HTTP_PROXY", Some("http://proxy:7890"));
    set_env_pair("HTTPS_PROXY", Some("http://proxy:7890"));
    set_env_pair("ALL_PROXY", Some("http://proxy:7890"));
    set_env_pair("NO_PROXY", Some("localhost,127.0.0.1"));

    let info = current_local_cli_environment();
    assert_eq!(info.http_proxy.as_deref(), Some("http://proxy:7890"));
    assert_eq!(info.https_proxy.as_deref(), Some("http://proxy:7890"));
    assert_eq!(info.all_proxy.as_deref(), Some("http://proxy:7890"));
    assert_eq!(info.no_proxy.as_deref(), Some("localhost,127.0.0.1"));
}

#[test]
fn cli_workspace_dir_is_a_fixed_dedicated_subdir() {
    let base = create_temp_dir("niko-buddy-cli-workspace-test");
    let dir = ensure_cli_workspace_dir_in(&base).unwrap();
    assert!(dir.is_dir());
    assert_eq!(
        dir.strip_prefix(&base).unwrap(),
        Path::new("com.niko-buddy.app").join("cli-workspace")
    );
    // Same path every time: spawns reuse one directory instead of piling
    // up per-cwd CLI state (e.g. ~/.claude/projects/<cwd>).
    assert_eq!(ensure_cli_workspace_dir_in(&base).unwrap(), dir);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn cli_gate_target_keys_on_request_not_machine() {
    let base = cli_gate_target("claude", "m", &[b"hello"]);
    let (label, req) = base.split_once("#req=").expect("digest suffix");
    assert_eq!(label, "cli-workspace/claude");
    assert_eq!(req.len(), 16);
    assert!(req
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    // Stable for the identical request.
    assert_eq!(cli_gate_target("claude", "m", &[b"hello"]), base);
    // Any change in provider, model or payload is a different key.
    for other in [
        cli_gate_target("codex", "m", &[b"hello"]),
        cli_gate_target("claude", "m2", &[b"hello"]),
        cli_gate_target("claude", "m", &[b"hello!"]),
        cli_gate_target("claude", "m", &[b"hel", b"lo"]),
    ] {
        assert_ne!(other, base);
    }
    assert_ne!(
        cli_gate_target("p", "m", &[b"ab", b"c"]),
        cli_gate_target("p", "m", &[b"a", b"bc"])
    );
}

#[test]
fn cli_workspace_is_never_under_shared_temp() {
    let _guard = env_mutex_lock();
    if let Some(base) = cli_workspace_base() {
        let dir = cli_workspace_dir_under(&base);
        assert!(!dir.starts_with(std::env::temp_dir()), "{}", dir.display());
    }
}

// ── Test helpers ────────────────────────────────────────────────────────

fn create_temp_dir(prefix: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{nanos}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Acquire a process-wide mutex so env-var mutations in tests don't race.
fn env_mutex_lock() -> std::sync::MutexGuard<'static, ()> {
    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());
    ENV_MUTEX
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Set or remove an env var for both its upper-case and lower-case forms.
fn set_env_pair(key: &str, value: Option<&str>) {
    let lower = key.to_ascii_lowercase();
    match value {
        Some(v) => {
            std::env::set_var(key, v);
            std::env::set_var(lower, v);
        }
        None => {
            std::env::remove_var(key);
            std::env::remove_var(lower);
        }
    }
}

#[test]
fn cli_workspace_resolution_fails_closed() {
    // 无缓存根、相对路径根、根下无法建目录：一律报错，不得回退到 $HOME 或继承的 cwd。
    let err = ensure_cli_workspace_dir_from(None).unwrap_err();
    assert!(err.contains("Cannot resolve"), "{err}");
    let err = ensure_cli_workspace_dir_from(Some(PathBuf::from("relative/cache"))).unwrap_err();
    assert!(err.contains("Cannot resolve"), "{err}");
    assert!(!Path::new("relative").exists());

    let base = create_temp_dir("niko-buddy-cli-workspace-failclosed");
    let file_base = base.join("not-a-dir");
    std::fs::write(&file_base, b"x").unwrap();
    let err = ensure_cli_workspace_dir_from(Some(file_base)).unwrap_err();
    assert!(err.contains("Failed to create"), "{err}");
    let _ = std::fs::remove_dir_all(&base);
}
