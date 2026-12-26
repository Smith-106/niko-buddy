use super::*;
use std::path::PathBuf;

#[cfg(not(windows))]
fn write_fake_subagent_script(dir: &Path, name: &str, win_body: &str, unix_body: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = unix_body;
        let path = dir.join(format!("{name}.cmd"));
        std::fs::write(&path, win_body).expect("write fake subagent cmd");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = win_body;
        let path = dir.join(name);
        std::fs::write(&path, unix_body).expect("write fake subagent sh");
        let mut perms = std::fs::metadata(&path).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        path
    }
}

#[test]
fn role_and_effort_and_model_validation_blocks_flag_injection() {
    assert_eq!(normalize_subagent_role(None).unwrap(), "reviewer");
    assert_eq!(
        normalize_subagent_role(Some(" Architect ")).unwrap(),
        "architect"
    );
    assert!(normalize_subagent_role(Some("admin")).is_err());

    assert_eq!(normalize_subagent_effort(None).unwrap(), None);
    assert_eq!(
        normalize_subagent_effort(Some("HIGH")).unwrap(),
        Some("high")
    );
    assert!(normalize_subagent_effort(Some("extreme")).is_err());

    assert_eq!(
        normalize_subagent_model(Some(" gemini-3.8-flash-high "))
            .unwrap()
            .as_deref(),
        Some("gemini-3.8-flash-high")
    );
    assert!(normalize_subagent_model(Some("--dangerously-skip-permissions")).is_err());
    assert!(normalize_subagent_model(Some("-p")).is_err());
    assert!(normalize_subagent_model(Some("model with spaces")).is_err());
    assert!(normalize_subagent_model(Some("a".repeat(81).as_str())).is_err());
}

#[test]
fn task_and_context_validation_enforces_bounds_and_nul() {
    assert!(validate_task_and_context("   ", None).is_err());
    assert!(validate_task_and_context("bad\0task", None).is_err());
    assert!(validate_task_and_context(&"x".repeat(MAX_TASK_CHARS + 1), None).is_err());
    assert!(validate_task_and_context("ok", Some("bad\0ctx")).is_err());
    assert!(
        validate_task_and_context("ok", Some(&"y".repeat(MAX_CONTEXT_EXCERPT_CHARS + 1))).is_err()
    );

    let (task, ctx) = validate_task_and_context("  Audit Ch 12  ", Some("   ")).unwrap();
    assert_eq!(task, "Audit Ch 12");
    assert_eq!(ctx, None);
}

#[test]
fn timeout_clamping_bounds_range() {
    assert_eq!(clamp_timeout_secs(None), 120);
    assert_eq!(clamp_timeout_secs(Some(1)), 15);
    assert_eq!(clamp_timeout_secs(Some(90)), 90);
    assert_eq!(clamp_timeout_secs(Some(999)), 300);
}

#[test]
fn build_subagent_args_never_passes_dangerous_or_override_flags() {
    let prompt = build_delegated_subagent_prompt("reviewer", "Check continuity", Some("Ch 5"));
    assert!(prompt.contains("Draft-first"));
    assert!(prompt.contains("read-only"));
    assert!(prompt.contains("Role: reviewer"));
    assert!(prompt.contains("Check continuity"));
    assert!(prompt.contains("Ch 5"));

    let args = build_subagent_args(
        &prompt,
        120,
        true,
        Some("gemini-3.8-flash-medium"),
        Some("medium"),
    );
    assert_eq!(args[0], "-p");
    assert_eq!(args[1], prompt);
    assert!(args.windows(2).any(|w| w == ["--output-format", "json"]));
    assert!(args.windows(2).any(|w| w == ["--print-timeout", "120s"]));
    assert!(args.contains(&"--sandbox".to_string()));
    assert!(args
        .windows(2)
        .any(|w| w == ["--model", "gemini-3.8-flash-medium"]));
    assert!(args.windows(2).any(|w| w == ["--effort", "medium"]));

    for forbidden in [
        "--dangerously-skip-permissions",
        "--override_user_agent_name",
        "--yolo",
    ] {
        assert!(!args.iter().any(|a| a == forbidden));
    }

    let no_sandbox_args = build_subagent_args(&prompt, 60, false, None, None);
    assert!(!no_sandbox_args.contains(&"--sandbox".to_string()));
}

struct TempTestDir {
    path: PathBuf,
}

impl TempTestDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-subagent-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(windows)]
    fn canon(&self) -> PathBuf {
        strip_verbatim_prefix(&std::fs::canonicalize(&self.path).expect("canonicalize temp dir"))
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(windows)]
fn create_dir_junction(link: &Path, target: &Path) -> bool {
    std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn resolve_subagent_cwd_fails_closed_for_unsafe_paths() {
    let fallback = resolve_subagent_cwd(None, None, None).expect("fallback cli workspace");
    assert!(fallback.is_absolute());
    let blank_fallback =
        resolve_subagent_cwd(Some("   "), None, None).expect("blank fallback cli workspace");
    assert_eq!(blank_fallback, fallback);

    assert!(resolve_subagent_cwd(Some("relative/path"), None, None).is_err());
    assert!(resolve_subagent_cwd(Some("/nonexistent/niko-subagent-xyz"), None, None).is_err());
    assert!(resolve_subagent_cwd(Some("C:\\bad\0path"), None, None).is_err());
    assert!(resolve_subagent_cwd(Some("C:\\bad\npath"), None, None).is_err());
    assert!(resolve_subagent_cwd(Some("/"), None, None).is_err());

    let tmp = TempTestDir::new("unsafe");
    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&tmp.path().to_string_lossy()).unwrap();

    for bad_prefix in [
        r"\\server\share\proj",
        "//server/share/proj",
        r"\\?\C:\temp",
        r"\\?\UNC\server\share\proj",
        r"\\.\C:\temp",
        "//?/C:/temp",
        "//./C:/temp",
    ] {
        assert!(
            resolve_subagent_cwd(Some(bad_prefix), Some(&store), Some(tmp.path())).is_err(),
            "must reject prefix `{bad_prefix}`"
        );
    }

    #[cfg(windows)]
    {
        assert!(resolve_subagent_cwd(Some(r"C:\"), Some(&store), Some(tmp.path())).is_err());
        assert!(resolve_subagent_cwd(Some("C:/"), Some(&store), Some(tmp.path())).is_err());
        assert!(resolve_subagent_cwd(Some(r"C:\Windows"), Some(&store), Some(tmp.path())).is_err());
        assert!(
            resolve_subagent_cwd(Some(r"C:\Windows\System32"), Some(&store), Some(tmp.path()))
                .is_err()
        );
        let verbatim_valid = format!(r"\\?\{}", tmp.canon().display());
        assert!(
            resolve_subagent_cwd(Some(&verbatim_valid), Some(&store), Some(tmp.path())).is_err()
        );
    }

    #[cfg(not(windows))]
    {
        assert!(resolve_subagent_cwd(Some("/etc"), Some(&store), Some(tmp.path())).is_err());
        assert!(resolve_subagent_cwd(Some("/usr"), Some(&store), Some(tmp.path())).is_err());
    }

    for cred_rel in [".ssh", ".gnupg", ".aws", ".kube", ".gemini"] {
        let cred_dir = tmp.path().join(cred_rel);
        std::fs::create_dir_all(&cred_dir).unwrap();
        assert!(
            resolve_subagent_cwd(
                Some(&cred_dir.to_string_lossy()),
                Some(&store),
                Some(tmp.path())
            )
            .is_err(),
            "must reject credential dir `{cred_rel}`"
        );
    }
    let gh_dir = tmp.path().join(".config").join("gh");
    std::fs::create_dir_all(&gh_dir).unwrap();
    assert!(resolve_subagent_cwd(
        Some(&gh_dir.to_string_lossy()),
        Some(&store),
        Some(tmp.path())
    )
    .is_err());

    let regular_file = tmp.path().join("note.md");
    std::fs::write(&regular_file, "hello").unwrap();
    assert!(resolve_subagent_cwd(
        Some(&regular_file.to_string_lossy()),
        Some(&store),
        Some(tmp.path())
    )
    .is_err());

    let traversal = format!("{}\\..\\other", tmp.path().to_string_lossy());
    assert!(resolve_subagent_cwd(Some(&traversal), Some(&store), Some(tmp.path())).is_err());

    let untrusted = TempTestDir::new("untrusted");
    let untrusted_err = resolve_subagent_cwd(
        Some(&untrusted.path().to_string_lossy()),
        Some(&store),
        None,
    )
    .expect_err("untrusted dir must fail closed");
    assert!(
        untrusted_err.starts_with("WORKSPACE_UNTRUSTED:"),
        "unexpected error: {untrusted_err}"
    );
    let no_ctx_err = resolve_subagent_cwd(Some(&untrusted.path().to_string_lossy()), None, None)
        .expect_err("dir without store or active root must fail closed");
    assert!(
        no_ctx_err.starts_with("WORKSPACE_UNTRUSTED:"),
        "unexpected error: {no_ctx_err}"
    );
}

#[test]
fn resolve_subagent_cwd_allows_trusted_workspace_and_active_project_root() {
    let root_a = TempTestDir::new("trusted-a");
    let child_a = root_a.path().join("chapters");
    std::fs::create_dir_all(&child_a).unwrap();

    let root_b = TempTestDir::new("active-b");
    let child_b = root_b.path().join("drafts");
    std::fs::create_dir_all(&child_b).unwrap();

    let sibling_prefix = TempTestDir::new("active-b-sibling");
    let sibling_dir = sibling_prefix.path().join("active-b2");
    let root_b_parent_proj = sibling_prefix.path().join("active-b");
    let root_b_parent_proj2 = sibling_dir.join("sub");
    std::fs::create_dir_all(&root_b_parent_proj).unwrap();
    std::fs::create_dir_all(&root_b_parent_proj2).unwrap();

    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&root_a.path().to_string_lossy()).unwrap();

    let resolved_a =
        resolve_subagent_cwd(Some(&child_a.to_string_lossy()), Some(&store), None).unwrap();
    assert_eq!(
        resolved_a,
        strip_verbatim_prefix(&std::fs::canonicalize(&child_a).unwrap())
    );

    let empty_store = TrustedWorkspacesStore::in_memory();
    let resolved_b = resolve_subagent_cwd(
        Some(&child_b.to_string_lossy()),
        Some(&empty_store),
        Some(root_b.path()),
    )
    .unwrap();
    assert_eq!(
        resolved_b,
        strip_verbatim_prefix(&std::fs::canonicalize(&child_b).unwrap())
    );

    let spoof_err = resolve_subagent_cwd(
        Some(&root_b_parent_proj2.to_string_lossy()),
        Some(&empty_store),
        Some(&root_b_parent_proj),
    )
    .expect_err("sibling prefix spoof must be rejected");
    assert!(spoof_err.starts_with("WORKSPACE_UNTRUSTED:"));

    assert!(resolve_subagent_cwd(
        Some(&child_b.to_string_lossy()),
        None,
        Some(Path::new("relative/proj"))
    )
    .unwrap_err()
    .starts_with("WORKSPACE_UNTRUSTED:"));
    assert!(resolve_subagent_cwd(
        Some(&child_b.to_string_lossy()),
        None,
        Some(Path::new(r"\\server\share\proj"))
    )
    .unwrap_err()
    .starts_with("WORKSPACE_UNTRUSTED:"));

    #[cfg(windows)]
    {
        let verbatim_active_root = std::fs::canonicalize(root_b.path()).unwrap();
        let resolved_verbatim_root = resolve_subagent_cwd(
            Some(&child_b.to_string_lossy()),
            None,
            Some(&verbatim_active_root),
        )
        .unwrap();
        assert_eq!(resolved_verbatim_root, resolved_b);

        let mixed_case = child_b.to_string_lossy().to_uppercase();
        assert!(resolve_subagent_cwd(Some(&mixed_case), None, Some(root_b.path())).is_ok());
    }
}

#[test]
fn resolve_subagent_cwd_rejects_symlinks_and_windows_junctions() {
    let base = TempTestDir::new("symlink");
    let project = base.path().join("project");
    let real_target = base.path().join("outside-target");
    let inside_sub = real_target.join("nested");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&inside_sub).unwrap();

    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&project.to_string_lossy()).unwrap();

    #[cfg(windows)]
    {
        let junction = project.join("linked-out");
        assert!(
            create_dir_junction(&junction, &real_target),
            "test requires Windows directory junction creation"
        );
        assert!(
            resolve_subagent_cwd(
                Some(&junction.to_string_lossy()),
                Some(&store),
                Some(&project)
            )
            .is_err(),
            "directory junction itself must be rejected"
        );
        assert!(
            resolve_subagent_cwd(
                Some(&junction.join("nested").to_string_lossy()),
                Some(&store),
                Some(&project)
            )
            .is_err(),
            "child path under directory junction must be rejected"
        );
        assert!(
            resolve_subagent_cwd(Some(&inside_sub.to_string_lossy()), None, Some(&junction))
                .is_err(),
            "junction as active_project_root must not authorize"
        );
        let _ = std::fs::remove_dir(&junction);
    }

    #[cfg(unix)]
    {
        let link = project.join("linked-out");
        std::os::unix::fs::symlink(&real_target, &link).unwrap();
        assert!(
            resolve_subagent_cwd(Some(&link.to_string_lossy()), Some(&store), Some(&project))
                .is_err()
        );
        assert!(resolve_subagent_cwd(
            Some(&link.join("nested").to_string_lossy()),
            Some(&store),
            Some(&project)
        )
        .is_err());
    }
}

#[tokio::test]
async fn antigravity_subagent_cancel_terminates_active_child_and_cleans_registry() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let state = AntigravitySubagentState::default();

    assert!(!do_antigravity_subagent_cancel(&state, "").await.unwrap());
    assert!(!do_antigravity_subagent_cancel(&state, "   ").await.unwrap());
    assert!(!do_antigravity_subagent_cancel(&state, "missing-run-id")
        .await
        .unwrap());

    let mut reg = state.register("run-cancel-1").unwrap();
    assert!(
        state.register("run-cancel-1").is_err(),
        "duplicate active run_id must be rejected"
    );

    #[cfg(windows)]
    let cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping", "-n", "30", "127.0.0.1"]);
        c
    };
    #[cfg(not(windows))]
    let cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", "sleep 30"]);
        c
    };

    let child_fut = execute_monitored_child(cmd, 30, Duration::from_secs(35), Some(&mut reg));
    let cancel_fut = async {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let first = do_antigravity_subagent_cancel(&state, "run-cancel-1")
            .await
            .unwrap();
        let second = do_antigravity_subagent_cancel(&state, "run-cancel-1")
            .await
            .unwrap();
        (first, second)
    };

    let started = std::time::Instant::now();
    let (child_res, (first_cancel, second_cancel)) = tokio::join!(child_fut, cancel_fut);
    let elapsed = started.elapsed();

    assert!(first_cancel, "first cancel on active run must return true");
    assert!(
        !second_cancel,
        "duplicate cancel on already-cancelled run must return false"
    );
    let err = child_res.err().expect("cancelled child must return Err");
    assert!(err.contains("cancelled"), "unexpected error message: {err}");
    assert!(
        elapsed < Duration::from_secs(10),
        "cancellation should terminate promptly, took {elapsed:?}"
    );

    drop(reg);
    assert!(
        !do_antigravity_subagent_cancel(&state, "run-cancel-1")
            .await
            .unwrap(),
        "run_id must be removed after registration drop"
    );

    let mut ok_reg = state.register("run-ok-1").unwrap();
    #[cfg(windows)]
    let ok_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "echo", "subagent-ok"]);
        c
    };
    #[cfg(not(windows))]
    let ok_cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "echo subagent-ok"]);
        c
    };
    let ok_out = execute_monitored_child(ok_cmd, 15, Duration::from_secs(20), Some(&mut ok_reg))
        .await
        .expect("normal command completes");
    assert!(ok_out.exit_success);
    assert!(String::from_utf8_lossy(&ok_out.stdout_bytes).contains("subagent-ok"));
    drop(ok_reg);
    assert!(!do_antigravity_subagent_cancel(&state, "run-ok-1")
        .await
        .unwrap());
}

#[tokio::test]
async fn do_antigravity_subagent_run_rejects_untrusted_workspace_before_spawn() {
    let state = AntigravitySubagentState::default();
    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    let untrusted = TempTestDir::new("run-untrusted");

    let err = do_antigravity_subagent_run(AntigravitySubagentRunInput {
        task: "Audit continuity".to_string(),
        role: Some("reviewer".to_string()),
        workspace_path: Some(untrusted.path().to_string_lossy().into_owned()),
        context_excerpt: None,
        model: None,
        effort: None,
        sandbox: Some(true),
        timeout_secs: Some(30),
        run_id: Some("run-untrusted-1".to_string()),
        state: &state,
        trusted_workspaces: Some(Arc::clone(&store)),
        active_project_root: None,
    })
    .await
    .expect_err("untrusted workspace must fail closed before spawning agy");

    assert!(err.starts_with("WORKSPACE_UNTRUSTED:"), "{err}");
    assert!(!do_antigravity_subagent_cancel(&state, "run-untrusted-1")
        .await
        .unwrap());
}

#[tokio::test]
async fn do_antigravity_subagent_run_rejects_sandbox_false_fail_closed() {
    let state = AntigravitySubagentState::default();
    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    let trusted_dir = TempTestDir::new("sandbox-lock");
    store
        .add_root(&trusted_dir.path().to_string_lossy())
        .expect("trust dir");

    let err = do_antigravity_subagent_run(AntigravitySubagentRunInput {
        task: "Audit continuity".to_string(),
        role: Some("reviewer".to_string()),
        workspace_path: Some(trusted_dir.path().to_string_lossy().into_owned()),
        context_excerpt: None,
        model: None,
        effort: None,
        sandbox: Some(false),
        timeout_secs: Some(30),
        run_id: Some("run-sandbox-false-1".to_string()),
        state: &state,
        trusted_workspaces: Some(Arc::clone(&store)),
        active_project_root: Some(trusted_dir.path()),
    })
    .await
    .expect_err("sandbox: Some(false) must fail closed before spawning agy");

    assert!(
        err.contains("sandbox cannot be disabled"),
        "unexpected err: {err}"
    );
    assert!(
        !do_antigravity_subagent_cancel(&state, "run-sandbox-false-1")
            .await
            .unwrap()
    );
}

#[test]
fn parse_headless_json_envelope_handles_success_error_noise_and_redaction() {
    let success_json = r#"{"conversation_id":"conv-1","status":"SUCCESS","response":"Bearer ya29.secret-tok clean review","duration_seconds":2.5,"num_turns":1,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":40,"total_tokens":125}}"#;
    let ok_res = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/proj".to_string(),
        binary_path: "/usr/bin/agy".to_string(),
        exit_success: true,
        exit_code: Some(0),
        stdout_bytes: success_json.as_bytes(),
        stdout_truncated: false,
        stderr_bytes: b"Authorization: Basic dXNlcjpwYXNz",
        stderr_truncated: false,
    });
    assert!(ok_res.ok);
    assert_eq!(ok_res.status, "SUCCESS");
    assert_eq!(ok_res.conversation_id.as_deref(), Some("conv-1"));
    assert_eq!(ok_res.response, "Bearer [REDACTED] clean review");
    assert!(ok_res
        .stderr_summary
        .as_deref()
        .unwrap()
        .contains("[REDACTED]"));
    assert_eq!(ok_res.usage.as_ref().unwrap().total_tokens, Some(125));

    let err_json =
        "noisy prelude\n{\"conversation_id\":\"\",\"status\":\"ERROR\",\"response\":\"\",\"error\":\"authentication required Bearer tok123\",\"duration_seconds\":0.1,\"num_turns\":0}";
    let err_res = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "researcher",
        sandbox: true,
        workspace_path: "/proj".to_string(),
        binary_path: "/usr/bin/agy".to_string(),
        exit_success: false,
        exit_code: Some(1),
        stdout_bytes: err_json.as_bytes(),
        stdout_truncated: false,
        stderr_bytes: b"",
        stderr_truncated: false,
    });
    assert!(!err_res.ok);
    assert_eq!(err_res.status, "ERROR");
    assert_eq!(
        err_res.error.as_deref(),
        Some("authentication required Bearer [REDACTED]")
    );

    let non_json = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/proj".to_string(),
        binary_path: "/usr/bin/agy".to_string(),
        exit_success: false,
        exit_code: Some(2),
        stdout_bytes: b"not json",
        stdout_truncated: false,
        stderr_bytes: b"",
        stderr_truncated: false,
    });
    assert!(!non_json.ok);
    assert!(non_json.error.as_deref().unwrap().contains("not json"));
}

#[tokio::test]
async fn antigravity_subagent_cancel_before_register_prevents_spawn_and_consumes_tombstone() {
    let state = AntigravitySubagentState::default();
    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    let trusted_dir = TempTestDir::new("early-cancel");
    store
        .add_root(&trusted_dir.path().to_string_lossy())
        .expect("trust dir");

    assert!(!do_antigravity_subagent_cancel(&state, "run-early-cancel")
        .await
        .unwrap());

    let err = do_antigravity_subagent_run(AntigravitySubagentRunInput {
        task: "Audit continuity".to_string(),
        role: Some("reviewer".to_string()),
        workspace_path: Some(trusted_dir.path().to_string_lossy().into_owned()),
        context_excerpt: None,
        model: None,
        effort: None,
        sandbox: Some(true),
        timeout_secs: Some(30),
        run_id: Some("run-early-cancel".to_string()),
        state: &state,
        trusted_workspaces: Some(Arc::clone(&store)),
        active_project_root: Some(trusted_dir.path()),
    })
    .await
    .expect_err("early cancel tombstone must block subagent start");
    assert!(err.contains("cancelled"), "unexpected err: {err}");

    let reg = state
        .register("run-early-cancel")
        .expect("consumed tombstone must allow subsequent run_id reuse");
    drop(reg);
}

#[tokio::test]
async fn antigravity_subagent_pre_cancel_is_bounded_by_max_entries() {
    let state = AntigravitySubagentState::default();
    for idx in 0..(MAX_PRE_CANCEL_ENTRIES + 16) {
        let run_id = format!("early-bound-{idx}");
        assert!(!do_antigravity_subagent_cancel(&state, &run_id)
            .await
            .unwrap());
    }
    let guard = state.inner.lock().unwrap();
    assert!(guard.pre_cancelled.len() <= MAX_PRE_CANCEL_ENTRIES);
}

#[test]
fn antigravity_subagent_stop_sync_cancels_active_runs_even_when_poisoned() {
    let state = AntigravitySubagentState::default();
    let (tx, mut rx) = watch::channel(false);
    {
        let mut guard = state.inner.lock().unwrap();
        guard.runs.insert(
            "exit-run-1".to_string(),
            ActiveSubagentRun {
                cancel_tx: tx,
                process_tree: Arc::new(Mutex::new(None)),
            },
        );
    }
    state.stop_sync();
    assert!(*rx.borrow_and_update());
    assert!(state.inner.lock().unwrap().runs.is_empty());

    let state = Arc::new(AntigravitySubagentState::default());
    let cloned = Arc::clone(&state);
    let _ = std::thread::spawn(move || {
        let _guard = cloned.inner.lock().unwrap();
        panic!("poison inner");
    })
    .join();
    state.stop_sync();
}

#[test]
fn assert_subagent_workspace_fs_scope_enforces_boundary_and_allows_trusted_roots() {
    let store = TrustedWorkspacesStore::in_memory();
    assert!(assert_subagent_workspace_fs_scope(None, &store).is_ok());
    assert!(assert_subagent_workspace_fs_scope(Some("   "), &store).is_ok());

    let trusted_dir = TempTestDir::new("scope-trusted");
    let trusted_str = trusted_dir.path().to_string_lossy().into_owned();
    store.add_root(&trusted_str).expect("trust dir");
    assert!(assert_subagent_workspace_fs_scope(Some(&trusted_str), &store).is_ok());

    let rel_err = assert_subagent_workspace_fs_scope(Some("relative/smoke-workspace"), &store)
        .expect_err("relative workspace must fail closed with FS_SCOPE_DENIED");
    assert!(
        rel_err.contains("FS_SCOPE_DENIED"),
        "unexpected error: {rel_err}"
    );
}

#[tokio::test]
async fn wave2b_subagent_truncation_envelope_edges_debug_and_run_id_validation() {
    // 1) truncate_chars branches (short, <=3, >3).
    assert_eq!(truncate_chars("abc", 3), "abc");
    assert_eq!(truncate_chars("abcdef", 3), "abc");
    assert_eq!(truncate_chars("abcdefgh", 6), "abc...");

    // 2) read_bounded_stream truncation (take < n and kept.len() >= max_bytes).
    let payload = vec![b'z'; 32];
    let (kept, truncated) = read_bounded_stream(std::io::Cursor::new(payload), 10)
        .await
        .expect("bounded read");
    assert_eq!(kept.len(), 10);
    assert!(truncated);

    // 3) parse_headless_json_envelope uncovered branches.
    let stdout_trunc = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/p".into(),
        binary_path: "/b".into(),
        exit_success: true,
        exit_code: Some(0),
        stdout_bytes: b"{partial",
        stdout_truncated: true,
        stderr_bytes: b"err line",
        stderr_truncated: true,
    });
    assert!(!stdout_trunc.ok);
    assert!(stdout_trunc
        .stderr_summary
        .unwrap_or_default()
        .contains("[stderr truncated]"));
    assert!(stdout_trunc.error.unwrap_or_default().contains("byte cap"));

    let env_no_err_with_stderr = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/p".into(),
        binary_path: "/b".into(),
        exit_success: false,
        exit_code: Some(4),
        stdout_bytes: br#"{"status":"ERROR","response":""}"#,
        stdout_truncated: false,
        stderr_bytes: b"stderr fallback msg",
        stderr_truncated: false,
    });
    assert_eq!(
        env_no_err_with_stderr.error.as_deref(),
        Some("stderr fallback msg")
    );

    let env_no_err_no_stderr = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/p".into(),
        binary_path: "/b".into(),
        exit_success: false,
        exit_code: Some(5),
        stdout_bytes: br#"{"status":"FAILED","response":""}"#,
        stdout_truncated: false,
        stderr_bytes: b"",
        stderr_truncated: false,
    });
    assert!(env_no_err_no_stderr
        .error
        .unwrap_or_default()
        .contains("FAILED"));

    let fallback_stderr = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/p".into(),
        binary_path: "/b".into(),
        exit_success: false,
        exit_code: Some(6),
        stdout_bytes: b"   ",
        stdout_truncated: false,
        stderr_bytes: b"only stderr",
        stderr_truncated: false,
    });
    assert_eq!(fallback_stderr.error.as_deref(), Some("only stderr"));

    let fallback_empty_ok = parse_headless_json_envelope(HeadlessEnvelopeInput {
        role: "reviewer",
        sandbox: true,
        workspace_path: "/p".into(),
        binary_path: "/b".into(),
        exit_success: true,
        exit_code: Some(0),
        stdout_bytes: b"",
        stdout_truncated: false,
        stderr_bytes: b"",
        stderr_truncated: false,
    });
    assert!(fallback_empty_ok
        .error
        .unwrap_or_default()
        .contains("Expected JSON envelope"));

    // 4) AntigravitySubagentState::fmt Debug & normalize_run_id errors.
    let state = AntigravitySubagentState::default();
    let dbg = format!("{state:?}");
    assert!(dbg.contains("AntigravitySubagentState"));
    assert!(normalize_run_id(Some("bad\0id")).is_err());
    assert!(normalize_run_id(Some("   ")).unwrap().is_none());
    assert!(normalize_run_id(Some(&"r".repeat(MAX_RUN_ID_CHARS + 1))).is_err());
    assert!(!state.cancel("bad\nid"));

    // 5) run_cancellable & wait_for_cancel branches.
    let out_none = run_cancellable(async { 42 }, None).await.expect("none");
    assert_eq!(out_none, 42);
    let mut reg = state.register("run-cancellable").unwrap();
    let out_ok = run_cancellable(async { 7 }, Some(&mut reg))
        .await
        .expect("ok");
    assert_eq!(out_ok, 7);
    assert!(state.cancel("run-cancellable"));
    assert!(run_cancellable(async { 9 }, Some(&mut reg)).await.is_err());
    drop(reg);

    // 6) execute_monitored_child spawn error & hard timeout.
    let missing = Command::new("definitely-missing-agy-subagent-w2b");
    assert!(
        execute_monitored_child(missing, 15, Duration::from_secs(5), None)
            .await
            .is_err()
    );
    #[cfg(windows)]
    let slow_cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping", "-n", "10", "127.0.0.1"]);
        c
    };
    #[cfg(not(windows))]
    let slow_cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "sleep 10"]);
        c
    };
    let to_err = execute_monitored_child(slow_cmd, 15, Duration::from_millis(80), None)
        .await
        .err()
        .expect("hard timeout");
    assert!(to_err.contains("timed out"), "{to_err}");
}

#[tokio::test]
async fn wave2b_subagent_run_with_fake_agy_and_tauri_command_locks() {
    use crate::tauri_test_harness::build_mock_app;
    use tauri::Manager;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempTestDir::new("fake-run");
    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store
        .add_root(&tmp.path().to_string_lossy())
        .expect("trust dir");

    #[cfg(windows)]
    let fake_ok = {
        let src = tmp.path().join("agy-sub-ok.rs");
        let exe = tmp.path().join("agy-sub-ok.exe");
        std::fs::write(
            &src,
            r#"fn main() { println!("{{\"conversation_id\":\"c-1\",\"status\":\"SUCCESS\",\"response\":\"done ok\",\"duration_seconds\":0.2,\"num_turns\":1}}"); }"#,
        )
        .expect("write fake subagent rs");
        let rustc_bin = std::env::var_os("RUSTC")
            .map(std::path::PathBuf::from)
            .filter(|p| p.is_file())
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(|h| {
                        std::path::PathBuf::from(h)
                            .join(".cargo")
                            .join("bin")
                            .join("rustc.exe")
                    })
                    .filter(|p| p.is_file())
            })
            .unwrap_or_else(|| std::path::PathBuf::from("rustc"));
        let status = std::process::Command::new(rustc_bin)
            .args([
                "--edition=2021",
                &src.to_string_lossy(),
                "-o",
                &exe.to_string_lossy(),
            ])
            .status()
            .expect("compile fake subagent exe");
        assert!(status.success(), "rustc failed for fake subagent exe");
        exe
    };
    #[cfg(not(windows))]
    let fake_ok = write_fake_subagent_script(
        tmp.path(),
        "agy-sub-ok",
        "",
        "#!/bin/sh\necho '{\"conversation_id\":\"c-1\",\"status\":\"SUCCESS\",\"response\":\"done ok\",\"duration_seconds\":0.2,\"num_turns\":1}'\n",
    );

    let state = AntigravitySubagentState::default();
    let res = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "Check draft".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: Some(tmp.path().to_string_lossy().into_owned()),
            context_excerpt: Some("Chapter 1".to_string()),
            model: Some("gemini-3.8-flash-high".to_string()),
            effort: Some("low".to_string()),
            sandbox: Some(true),
            timeout_secs: Some(30),
            run_id: Some("run-fake-ok".to_string()),
            state: &state,
            trusted_workspaces: Some(Arc::clone(&store)),
            active_project_root: Some(tmp.path()),
        },
        Some(&fake_ok),
    )
    .await
    .expect("fake subagent run ok");
    assert!(res.ok);
    assert_eq!(res.response, "done ok");
    assert_eq!(res.conversation_id.as_deref(), Some("c-1"));

    // Tauri commands reject when app_lock is locked.
    let (app, _win) = build_mock_app(|b| {
        b.manage(AntigravitySubagentState::default())
            .manage(Arc::new(TrustedWorkspacesStore::in_memory()))
    });
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let sub_state = app.state::<AntigravitySubagentState>();
    let tw_state = app.state::<Arc<TrustedWorkspacesStore>>();
    assert!(antigravity_subagent_run(
        sub_state.clone(),
        tw_state,
        "task".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("[app_lock]"));
    assert!(antigravity_subagent_cancel(sub_state, "r1".to_string())
        .await
        .unwrap_err()
        .contains("[app_lock]"));
}

#[tokio::test]
async fn wave3_subagent_roles_cancel_paths_and_bounded_stream_overflow() {
    // 1) All role_instruction arms (including fallback)
    for (role, needle) in [
        ("researcher", "Role: researcher"),
        ("architect", "Role: architect"),
        ("brainstorm", "Role: brainstorm"),
        ("other", "Role: subagent"),
    ] {
        let prompt = build_delegated_subagent_prompt(role, "Task body", None);
        assert!(prompt.contains(needle), "role={role} prompt={prompt}");
    }

    // 2) normalize_run_id(None) and cancelled_error(None)
    assert_eq!(normalize_run_id(None).unwrap(), None);
    assert_eq!(
        cancelled_error(None),
        "Controlled `agy` subagent run was cancelled"
    );

    // 3) read_bounded_stream spanning >8192-byte chunk buffer so `else { truncated = true; }` hits
    let big = vec![b'a'; 20_000];
    let (kept, truncated) = read_bounded_stream(std::io::Cursor::new(big), 8_192)
        .await
        .expect("multi-chunk bounded read");
    assert_eq!(kept.len(), 8_192);
    assert!(truncated);

    // 4) wait_for_cancel: already true + false-then-true transition
    let (tx_pre, mut rx_pre) = watch::channel(true);
    wait_for_cancel(Some(&mut rx_pre)).await;
    drop(tx_pre);

    let (tx, mut rx) = watch::channel(false);
    let waiter = tokio::spawn(async move {
        wait_for_cancel(Some(&mut rx)).await;
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    let _ = tx.send(false);
    tokio::time::sleep(Duration::from_millis(20)).await;
    let _ = tx.send(true);
    tokio::time::timeout(Duration::from_secs(2), waiter)
        .await
        .expect("wait_for_cancel wakes on true")
        .expect("join ok");

    // 5) execute_monitored_child rejects immediately when registration is pre-cancelled
    let state = AntigravitySubagentState::default();
    let mut reg = state.register("run-pre-cancelled-exec").unwrap();
    assert!(state.cancel("run-pre-cancelled-exec"));
    let cmd = Command::new("definitely-not-spawned-agy");
    let err = execute_monitored_child(cmd, 15, Duration::from_secs(5), Some(&mut reg))
        .await
        .err()
        .expect("pre-cancelled execute_monitored_child must fail before spawn");
    assert!(err.contains("cancelled"), "{err}");
    drop(reg);
}

#[tokio::test]
async fn w3b_subagent_read_error_and_uncancellable_helpers() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, ReadBuf};

    struct ErrReader;
    impl AsyncRead for ErrReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "pipe broken",
            )))
        }
    }

    let err = read_bounded_stream(ErrReader, 128)
        .await
        .expect_err("read_bounded_stream must propagate io error");
    assert_eq!(err.kind(), std::io::ErrorKind::BrokenPipe);

    let out = run_cancellable(async { 42u32 }, None)
        .await
        .expect("no registration runs future to completion");
    assert_eq!(out, 42);

    assert!(
        tokio::time::timeout(Duration::from_millis(20), wait_for_cancel(None))
            .await
            .is_err()
    );

    let (tx, mut rx) = watch::channel(false);
    drop(tx);
    assert!(
        tokio::time::timeout(Duration::from_millis(20), wait_for_cancel(Some(&mut rx)))
            .await
            .is_err()
    );
}

#[test]
fn w3c_subagent_ipc_validation_errors_when_unlocked() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    struct ResetLock;
    impl Drop for ResetLock {
        fn drop(&mut self) {
            crate::app_lock::__set_unlocked_for_test(false);
        }
    }

    let _serial = global_test_serial();
    let _reset = ResetLock;
    crate::app_lock::__set_unlocked_for_test(true);

    let (_app, win) = build_mock_app(|b| {
        b.manage(AntigravitySubagentState::default())
            .invoke_handler(tauri::generate_handler![
                antigravity_subagent_run,
                antigravity_subagent_cancel,
            ])
    });

    // Empty task
    assert!(invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({ "role": "researcher", "task": "   " }),
    )
    .is_err());
    // Invalid model
    assert!(invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({ "role": "researcher", "task": "check", "model": "--inject" }),
    )
    .is_err());
    // Sandbox disabled rejected
    assert!(invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({ "role": "researcher", "task": "check", "sandbox": false }),
    )
    .is_err());
    // Invalid reasoning effort
    assert!(invoke_ipc_json(
        &win,
        "antigravity_subagent_run",
        serde_json::json!({ "role": "researcher", "task": "check", "reasoningEffort": "ultra-invalid" }),
    )
    .is_err());
    // Cancel unknown run id
    let cancelled = invoke_ipc_json(
        &win,
        "antigravity_subagent_cancel",
        serde_json::json!({ "runId": "no-such-run-w3c" }),
    )
    .expect("cancel unknown run ok");
    assert_eq!(cancelled, serde_json::json!(false));
}

#[cfg(unix)]
#[tokio::test]
async fn w3c_unix_parity_subagent_exec_success_stderr_overflow_cancel_timeout() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = std::env::temp_dir().join(format!(
        "nb-subagent-unix-w3c-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).expect("create temp dir");
    let write_sh = |name: &str, body: &str| {
        let p = tmp.join(name);
        std::fs::write(&p, body).expect("write sh");
        let mut perms = std::fs::metadata(&p).expect("stat").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).expect("chmod 0o755");
        p
    };

    // 1) Non-zero exit with stderr
    let nz_sh = write_sh("nz.sh", "#!/bin/sh\necho 'unix-sub-err' >&2\nexit 4\n");
    let mut cmd_nz = Command::new(&nz_sh);
    cmd_nz
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let nz_res = tokio::time::timeout(
        Duration::from_secs(15),
        execute_monitored_child(cmd_nz, 5, Duration::from_secs(5), None),
    )
    .await
    .expect("nz child timeout")
    .expect("nz child executes");
    assert!(!nz_res.exit_success);
    assert_eq!(nz_res.exit_code, Some(4));
    assert!(String::from_utf8_lossy(&nz_res.stderr_bytes).contains("unix-sub-err"));

    // 2) Stdout overflow sets truncated flag (> MAX_STDOUT_BYTES = 4 MiB)
    let big_sh = write_sh(
        "big.sh",
        "#!/bin/sh\nawk 'BEGIN{s=\"0123456789abcdef\"; s=s s s s; s=s s s s; for(i=0;i<16800;i++) print s}'\n",
    );
    let mut cmd_big = Command::new(&big_sh);
    cmd_big
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let big_res = tokio::time::timeout(
        Duration::from_secs(15),
        execute_monitored_child(cmd_big, 10, Duration::from_secs(10), None),
    )
    .await
    .expect("big child timeout")
    .expect("big child executes");
    assert!(big_res.stdout_truncated);

    // 3) Hard timeout kills long-running unix script
    let slow_sh = write_sh("slow.sh", "#!/bin/sh\nexec sleep 15\n");
    let mut cmd_to = Command::new(&slow_sh);
    cmd_to
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let to_err = tokio::time::timeout(
        Duration::from_secs(15),
        execute_monitored_child(cmd_to, 1, Duration::from_millis(80), None),
    )
    .await
    .expect("timeout test guard")
    .err()
    .expect("timeout must fail");
    assert!(
        to_err.to_ascii_lowercase().contains("timed out"),
        "{to_err}"
    );

    // 4) Cancel during run aborts cleanly
    let state = Arc::new(AntigravitySubagentState::default());
    let mut reg = state.register("unix-cancel-live").expect("register");
    let state_c = Arc::clone(&state);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        state_c.cancel("unix-cancel-live");
    });
    let mut cmd_c = Command::new(&slow_sh);
    cmd_c
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let c_err = tokio::time::timeout(
        Duration::from_secs(15),
        execute_monitored_child(cmd_c, 5, Duration::from_secs(5), Some(&mut reg)),
    )
    .await
    .expect("cancel test guard")
    .err()
    .expect("cancel must fail");
    assert!(c_err.to_ascii_lowercase().contains("cancelled"), "{c_err}");

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn p1_2_subagent_safe_cli_rejects_ps1_non_npm_cmd_and_unpacks_npm_shim() {
    let dir = std::env::temp_dir().join(format!(
        "nb-p1-2-subagent-safe-cli-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir temp dir");
    let store = Arc::new(TrustedWorkspacesStore::in_memory());
    store
        .add_root(&dir.to_string_lossy())
        .expect("trust temp workspace");
    let state = AntigravitySubagentState::default();

    let make_input = |run_id: &str| AntigravitySubagentRunInput {
        task: "Check line 1 & line 2 | %PATH%".to_string(),
        role: Some("reviewer".to_string()),
        workspace_path: Some(dir.to_string_lossy().into_owned()),
        context_excerpt: Some("multi\nline\ncontext".to_string()),
        model: None,
        effort: None,
        sandbox: Some(true),
        timeout_secs: Some(20),
        run_id: Some(run_id.to_string()),
        state: &state,
        trusted_workspaces: Some(Arc::clone(&store)),
        active_project_root: Some(&dir),
    };

    // 1) `.ps1` 脚本必须被 build_safe_cli_command 明确拒绝。
    let ps1 = dir.join("agy.ps1");
    std::fs::write(&ps1, "Write-Output 'ok'\n").expect("write ps1");
    let err_ps1 = do_antigravity_subagent_run_inner(make_input("p1-2-ps1"), Some(&ps1))
        .await
        .expect_err(".ps1 must be rejected");
    assert!(
        err_ps1.contains(".ps1") || err_ps1.contains("PowerShell"),
        "unexpected ps1 error: {err_ps1}"
    );

    // 2) 非 npm 结构的普通 `.cmd` 批处理在携带多行 delegated_prompt 时，在 Windows 上必须安全拒绝（防批处理元字符注入）。
    #[cfg(windows)]
    {
        let plain_cmd = dir.join("plain-agy.cmd");
        std::fs::write(&plain_cmd, "@echo off\r\necho should-not-run\r\n")
            .expect("write plain cmd");
        let err_cmd =
            do_antigravity_subagent_run_inner(make_input("p1-2-plain-cmd"), Some(&plain_cmd))
                .await
                .expect_err("non-npm .cmd with multiline prompt must be rejected");
        assert!(
            err_cmd.contains("安全拒绝") || err_cmd.contains("批处理"),
            "unexpected plain .cmd error: {err_cmd}"
        );

        // 3) 合法 npm `.cmd` shim 应被解包为 `node.exe <script.js>`，原生安全传递含换行与元字符的 `-p` 参数。
        if which::which("node.exe").is_ok() || which::which("node").is_ok() {
            let bin_dir = dir.join("npm-bin");
            let pkg_dir = bin_dir.join("node_modules").join("fake-agy");
            std::fs::create_dir_all(&pkg_dir).expect("mkdir pkg");
            let script_js = pkg_dir.join("cli.js");
            std::fs::write(
                &script_js,
                "const pIdx = process.argv.indexOf('-p');\n\
                 const prompt = pIdx >= 0 ? process.argv[pIdx + 1] : '';\n\
                 const hasNewline = prompt.includes('\\n');\n\
                 const hasMeta = prompt.includes('&') && prompt.includes('|');\n\
                 console.log(JSON.stringify({ status: 'success', response: hasNewline && hasMeta ? 'unpacked-ok' : 'bad-prompt' }));\n",
            )
            .expect("write cli.js");
            let shim_cmd = bin_dir.join("agy.cmd");
            std::fs::write(
                &shim_cmd,
                "@ECHO off\r\n\"node\" \"%dp0%\\node_modules\\fake-agy\\cli.js\" %*\r\n",
            )
            .expect("write npm shim cmd");

            let res =
                do_antigravity_subagent_run_inner(make_input("p1-2-npm-shim"), Some(&shim_cmd))
                    .await
                    .expect("unpacked npm .cmd shim must succeed with multiline prompt");
            assert!(res.ok, "expected ok result: {res:?}");
            assert_eq!(res.response, "unpacked-ok");
        }
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn subagent_recursion_depth_guard_and_concurrency_cap_fail_closed() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;

    struct DepthEnvGuard(Option<String>);
    impl Drop for DepthEnvGuard {
        fn drop(&mut self) {
            match &self.0 {
                Some(prev) => std::env::set_var(SUBAGENT_DEPTH_ENV_VAR, prev),
                None => std::env::remove_var(SUBAGENT_DEPTH_ENV_VAR),
            }
        }
    }

    let state = AntigravitySubagentState::default();
    let store = Arc::new(TrustedWorkspacesStore::in_memory());

    // 1) NIKO_BUDDY_SUBAGENT_DEPTH >= 1 immediately blocks nested subagent recursion
    {
        let _guard = DepthEnvGuard(std::env::var(SUBAGENT_DEPTH_ENV_VAR).ok());
        std::env::set_var(SUBAGENT_DEPTH_ENV_VAR, "1");
        let rec_err = do_antigravity_subagent_run_inner(
            AntigravitySubagentRunInput {
                task: "Nested check".to_string(),
                role: Some("reviewer".to_string()),
                workspace_path: None,
                context_excerpt: None,
                model: None,
                effort: None,
                sandbox: Some(true),
                timeout_secs: Some(15),
                run_id: None,
                state: &state,
                trusted_workspaces: Some(Arc::clone(&store)),
                active_project_root: None,
            },
            None,
        )
        .await
        .expect_err("nested subagent recursion must be blocked");
        assert!(
            rec_err.contains("nested subagent recursion is blocked"),
            "got: {rec_err}"
        );
    }

    // 2) Exhausting MAX_CONCURRENT_SUBAGENTS permits blocks additional concurrent spawns
    let _permits = state
        .concurrency
        .acquire_many(MAX_CONCURRENT_SUBAGENTS as u32)
        .await
        .expect("acquire all concurrency permits");
    let cap_err = do_antigravity_subagent_run_inner(
        AntigravitySubagentRunInput {
            task: "Overflow check".to_string(),
            role: Some("reviewer".to_string()),
            workspace_path: None,
            context_excerpt: None,
            model: None,
            effort: None,
            sandbox: Some(true),
            timeout_secs: Some(15),
            run_id: None,
            state: &state,
            trusted_workspaces: Some(store),
            active_project_root: None,
        },
        None,
    )
    .await
    .expect_err("concurrency cap must reject excess subagent runs");
    assert!(
        cap_err.contains("too many concurrent subagent runs"),
        "got: {cap_err}"
    );
}
