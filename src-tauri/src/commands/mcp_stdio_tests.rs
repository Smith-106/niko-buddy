use std::path::PathBuf;

use super::*;

#[test]
fn validate_spawn_inputs_rejects_empty_and_control_chars() {
    assert!(validate_spawn_inputs("", &[], None).is_err());
    assert!(validate_spawn_inputs("   ", &[], None).is_err());
    assert!(validate_spawn_inputs("npx\nwhoami", &[], None).is_err());
    assert!(validate_spawn_inputs("npx\r", &[], None).is_err());
    assert!(validate_spawn_inputs("npx\0", &[], None).is_err());
    assert!(validate_spawn_inputs("npx", &["ok".into(), "bad\narg".into()], None).is_err());
    assert!(validate_spawn_inputs("npx", &["bad\0arg".into()], None).is_err());
    assert!(validate_spawn_inputs("npx", &[], Some("dir\r\n")).is_err());

    let (cmd, cwd) = validate_spawn_inputs("  npx  ", &["-y".into()], Some("  ")).unwrap();
    assert_eq!(cmd, "npx");
    assert_eq!(cwd, None);
}

#[tokio::test]
async fn spawn_enforces_agent_gate_and_isolates_distinct_servers() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let temp_root = std::env::temp_dir().join(format!(
        "nb-mcp-gate-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(temp_root.join(".novel/audit")).unwrap();
    crate::agent_gate::set_gate_project_root(temp_root.clone());
    crate::agent_gate::__reset_state_for_test();

    let state = McpStdioState::default();
    // 受保护 command 必被 agent_gate 硬拒绝
    let err_cmd = spawn_mcp_stdio_process(
        &state,
        McpStdioSpawnOptions {
            command: "QM/evil-tool.exe".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
    )
    .await
    .unwrap_err();
    assert!(
        err_cmd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "受保护 command 必须被 gate 拒绝：{err_cmd}"
    );

    // 受保护 cwd 必被 agent_gate 硬拒绝
    let err_cwd = spawn_mcp_stdio_process(
        &state,
        McpStdioSpawnOptions {
            command: "npx".to_string(),
            args: Some(vec!["-y".into(), "server-memory".into()]),
            cwd: Some(r"C:\proj\CANON".to_string()),
            env: None,
        },
    )
    .await
    .unwrap_err();
    assert!(
        err_cwd.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "受保护 cwd 必须被 gate 拒绝：{err_cwd}"
    );

    // 3 个以上不同 MCP 服务（不同 args 或 cwd）拥有不同指纹，不得误触发循环熔断
    for idx in 0..(crate::agent_gate::LOOP_THRESHOLD + 2) {
        let target = build_mcp_gate_target(
            "npx",
            &["-y".to_string(), format!("@mcp/server-{idx}")],
            Some(&format!("/work/server-{idx}")),
        );
        let out = crate::agent_gate::gate_authorize(
            "runCommand",
            &target,
            crate::agent_gate::GateActor::Cli,
        );
        assert!(
            out.may_proceed(),
            "不同 MCP 服务 {idx} 不得触发误熔断：{}",
            out.reason
        );
    }

    let _ = std::fs::remove_dir_all(&temp_root);
}

#[tokio::test]
async fn read_line_bounded_enforces_limit_and_clears_partial() {
    let (mut writer, reader_stream) = tokio::io::duplex(256);
    let mut reader = BufReader::new(reader_stream);
    let mut partial = Vec::new();
    let mut discarding_overflow = false;

    writer.write_all(b"12345678\r\n").await.unwrap();
    let exact = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
        .await
        .expect("正好达到上限的合法行应放行");
    assert_eq!(exact.as_deref(), Some("12345678"));
    assert!(partial.is_empty());
    assert!(!discarding_overflow);

    writer.write_all(b"123456789\nnext-ok\n").await.unwrap();
    let overflow = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
        .await
        .unwrap_err();
    assert!(overflow.contains("超过上限"), "{overflow}");
    assert!(partial.is_empty(), "超限后必须清空 partial 缓冲");
    assert!(!discarding_overflow);

    let next = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
        .await
        .expect("超限行之后的下一行应可继续读取");
    assert_eq!(next.as_deref(), Some("next-ok"));
}

#[tokio::test]
async fn read_line_bounded_preserves_partial_across_timeout_and_detects_eof() {
    let (mut writer, reader_stream) = tokio::io::duplex(256);
    let mut reader = BufReader::new(reader_stream);
    let mut partial = Vec::new();
    let mut discarding_overflow = false;

    writer.write_all(b"{\"jsonrpc\":\"2.0\",").await.unwrap();
    let timed_out = tokio::time::timeout(
        Duration::from_millis(25),
        read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024),
    )
    .await;
    assert!(timed_out.is_err(), "未收到换行符前应触发超时");
    assert_eq!(
        partial.as_slice(),
        b"{\"jsonrpc\":\"2.0\",".as_slice(),
        "超时后半行字节必须保留在 partial 中"
    );
    assert!(!discarding_overflow);

    writer.write_all(b"\"id\":1}\n").await.unwrap();
    let completed =
        read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024)
            .await
            .expect("补齐换行后应返回完整一行");
    assert_eq!(completed.as_deref(), Some("{\"jsonrpc\":\"2.0\",\"id\":1}"));
    assert!(partial.is_empty());

    drop(writer);
    let eof = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024)
        .await
        .expect("EOF 返回 Ok(None)");
    assert_eq!(eof, None);
}

#[tokio::test]
async fn read_line_bounded_drains_cross_chunk_overflow_and_recovers_after_timeout() {
    // 1) 多 chunk 超长行（无 `\n` 的首 chunk 已触发超限，后续 chunk 含残片与 `\n`，紧跟合法短 JSON 行）。
    let (mut writer, reader_stream) = tokio::io::duplex(256);
    let mut reader = BufReader::with_capacity(8, reader_stream);
    let mut partial = Vec::new();
    let mut discarding_overflow = false;

    let producer = tokio::spawn(async move {
        writer.write_all(b"123456").await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
        writer.write_all(b"789012").await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
        writer
            .write_all(b"TAIL-GARBAGE\n{\"id\":2}\n")
            .await
            .unwrap();
    });

    let overflow = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 8)
        .await
        .unwrap_err();
    assert!(overflow.contains("超过上限"), "{overflow}");
    assert!(partial.is_empty());
    assert!(!discarding_overflow);

    let next = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 64)
        .await
        .expect("排空超长行后应读到完整下一帧，不得出现 TAIL-GARBAGE 错位");
    assert_eq!(next.as_deref(), Some("{\"id\":2}"));
    producer.await.unwrap();

    // 2) 超限排空过程中遇 timeout 取消：下次读取仍先排空至 `\n` 并报错，再下一读才返回合法帧。
    let (mut writer2, reader_stream2) = tokio::io::duplex(256);
    let mut reader2 = BufReader::with_capacity(8, reader_stream2);
    let mut partial2 = Vec::new();
    let mut discarding2 = false;

    writer2.write_all(b"0123456789ABCDEF").await.unwrap();
    let timed_out = tokio::time::timeout(
        Duration::from_millis(30),
        read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 8),
    )
    .await;
    assert!(timed_out.is_err(), "未见到换行前排空应超时");
    assert!(
        discarding2,
        "超时取消时必须保持 discarding_overflow=true，防止残片被当成下一帧"
    );
    assert!(partial2.is_empty());

    writer2
        .write_all(b"STILL-OVERFLOW\n{\"id\":3}\n")
        .await
        .unwrap();
    let drained_err = read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 8)
        .await
        .unwrap_err();
    assert!(drained_err.contains("超过上限"), "{drained_err}");
    assert!(!discarding2);

    let clean = read_line_bounded(&mut reader2, &mut partial2, &mut discarding2, 64)
        .await
        .expect("排空完成后应读到干净的下一帧");
    assert_eq!(clean.as_deref(), Some("{\"id\":3}"));
}

#[test]
fn validate_spawn_env_blocks_dangerous_keys_and_control_chars() {
    let mut safe = HashMap::new();
    safe.insert("MCP_LOG_LEVEL".to_string(), "info".to_string());
    safe.insert(
        "OPENAI_API_BASE".to_string(),
        "https://example.com".to_string(),
    );
    validate_spawn_env(&safe).expect("normal env vars should pass");

    let secret_val = "super-secret-env-payload";
    for forbidden_key in [
        "LD_PRELOAD",
        "ld_preload",
        "LD_LIBRARY_PATH",
        "LD_AUDIT",
        "LD_DEBUG",
        "DYLD_INSERT_LIBRARIES",
        "dyld_library_path",
        "NODE_OPTIONS",
        "node_extra_ca_certs",
        "PYTHONSTARTUP",
        "PYTHONPATH",
        "pythonhome",
        "RUBYOPT",
        "RUBYLIB",
        "PERL5OPT",
        "PERL5LIB",
        "BASH_ENV",
        "BASH_FUNC_evil%%",
        "ENV",
        "IFS",
        "COMSPEC",
        "PATHEXT",
        "PROMPT_COMMAND",
        "ELECTRON_RUN_AS_NODE",
        "PATH",
        "path",
        "APPDATA",
        "USERPROFILE",
    ] {
        let mut env = HashMap::new();
        env.insert(forbidden_key.to_string(), secret_val.to_string());
        let err = validate_spawn_env(&env).expect_err("dangerous env var must be rejected");
        assert!(err.contains("禁止覆写"), "key={forbidden_key}, err={err}");
        assert!(
            !err.contains(secret_val),
            "error must never echo env value: {err}"
        );
    }

    for (bad_k, bad_v) in [
        ("", "ok"),
        ("   ", "ok"),
        ("BAD=KEY", "ok"),
        ("BAD\0KEY", "ok"),
        ("BAD\nKEY", "ok"),
        ("OK_KEY", "bad\0val"),
        ("OK_KEY", "bad\nval"),
    ] {
        let mut env = HashMap::new();
        env.insert(bad_k.to_string(), bad_v.to_string());
        assert!(
            validate_spawn_env(&env).is_err(),
            "invalid env ({bad_k:?}, {bad_v:?}) must be rejected"
        );
    }
}

#[tokio::test]
async fn mcp_stdio_enforces_concurrency_write_size_and_timeout_limits() {
    assert_eq!(MAX_MCP_STDIO_CHILDREN, 16);
    assert_eq!(MAX_MCP_STDIO_TIMEOUT_MS, 300_000);
    assert_eq!(MAX_MCP_STDIO_WRITE_BYTES, 4 * 1024 * 1024);

    assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN - 1).is_ok());
    assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN).is_err());

    assert_eq!(
        clamp_mcp_read_timeout_ms(None),
        DEFAULT_MCP_STDIO_TIMEOUT_MS
    );
    assert_eq!(clamp_mcp_read_timeout_ms(Some(0)), 1);
    assert_eq!(
        clamp_mcp_read_timeout_ms(Some(999_999)),
        MAX_MCP_STDIO_TIMEOUT_MS
    );
    assert_eq!(clamp_mcp_read_timeout_ms(Some(5_000)), 5_000);

    let state = McpStdioState::default();
    let oversized = "x".repeat(MAX_MCP_STDIO_WRITE_BYTES + 1);
    let write_err = write_mcp_stdio_payload(&state, 42, &oversized)
        .await
        .expect_err("oversized write payload must be rejected");
    assert!(write_err.contains("载荷体积超过上限"), "{write_err}");

    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let protected_err = check_resolved_program_gate(Path::new("/proj/QM/hidden-tool"))
        .expect_err("resolved protected target must be blocked by agent_gate");
    assert!(
        protected_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{protected_err}"
    );
}

struct RegistryTestDir(PathBuf);

impl RegistryTestDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-mcp-registry-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for RegistryTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn create_test_executable(dir: &Path, base_name: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let path = dir.join(format!("{base_name}.cmd"));
        std::fs::write(&path, "@echo off\r\necho mcp-ok\r\n").unwrap();
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(base_name);
        std::fs::write(&path, "#!/bin/sh\necho mcp-ok\n").unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }
}

#[test]
fn canonical_tuple_hash_is_deterministic_and_sensitive_to_every_component() {
    let mut env_a = HashMap::new();
    env_a.insert(" B_KEY ".to_string(), "val2".to_string());
    env_a.insert("A_KEY".to_string(), "val1".to_string());

    let mut env_b = HashMap::new();
    env_b.insert("A_KEY".to_string(), "val1".to_string());
    env_b.insert("B_KEY".to_string(), "val2".to_string());

    let base = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        None,
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_a)),
    );
    let reordered = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        None,
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_b)),
    );
    assert_eq!(base, reordered);

    // 长度前缀与字段分离防碰撞：["a", "bc"] != ["ab", "c"]
    let split_args = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        None,
        &["ab".to_string(), "c".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_a)),
    );
    assert_ne!(base, split_args);

    let diff_cmd = compute_mcp_tuple_sha256(
        "node2",
        "/usr/bin/node",
        None,
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_a)),
    );
    assert_ne!(base, diff_cmd);

    let diff_prog = compute_mcp_tuple_sha256(
        "node",
        "/opt/node",
        None,
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_a)),
    );
    assert_ne!(base, diff_prog);

    let diff_shim = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        Some("/opt/bin/mcp.cmd"),
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_a)),
    );
    assert_ne!(base, diff_shim);

    let diff_cwd = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        None,
        &["a".to_string(), "bc".to_string()],
        None,
        &canonical_sorted_env(Some(&env_a)),
    );
    assert_ne!(base, diff_cwd);

    let mut env_tampered = env_b.clone();
    env_tampered.insert("B_KEY".to_string(), "val2-tampered".to_string());
    let diff_env_val = compute_mcp_tuple_sha256(
        "node",
        "/usr/bin/node",
        None,
        &["a".to_string(), "bc".to_string()],
        Some("/work"),
        &canonical_sorted_env(Some(&env_tampered)),
    );
    assert_ne!(base, diff_env_val);
}

#[tokio::test]
async fn register_validates_before_dialog_and_rejects_decline() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = RegistryTestDir::new("validate-decline");
    let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");

    // 1) 非法环境变量在弹窗前即拒绝，绝不弹窗
    let mut confirm_called = false;
    let mut bad_env = HashMap::new();
    bad_env.insert("NODE_OPTIONS".to_string(), "--inspect".to_string());
    let env_err = register_mcp_stdio_with_confirm(
        &registry_path,
        McpStdioSpawnOptions {
            command: "node".to_string(),
            args: None,
            cwd: None,
            env: Some(bad_env),
        },
        |_| {
            confirm_called = true;
            async { true }
        },
    )
    .await
    .unwrap_err();
    assert!(env_err.contains("禁止覆写"), "{env_err}");
    assert!(!confirm_called, "输入校验失败时不得弹出确认框");

    // 2) 受保护路径在弹窗前即拒绝
    let mut gate_called = false;
    let gate_err = register_mcp_stdio_with_confirm(
        &registry_path,
        McpStdioSpawnOptions {
            command: "QM/evil-mcp".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
        |_| {
            gate_called = true;
            async { true }
        },
    )
    .await
    .unwrap_err();
    assert!(
        gate_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{gate_err}"
    );
    assert!(!gate_called, "受保护路径拒绝时不得弹出确认框");

    // 3) 真实可执行文件拒绝弹窗 -> MCP_STDIO_REGISTER_DECLINED 且不写盘
    let bin = create_test_executable(&tmp.0, "safe-mcp");
    let decline_err = register_mcp_stdio_with_confirm(
        &registry_path,
        McpStdioSpawnOptions {
            command: bin.to_string_lossy().into_owned(),
            args: Some(vec!["--stdio".to_string()]),
            cwd: Some(tmp.0.to_string_lossy().into_owned()),
            env: None,
        },
        |_| async { false },
    )
    .await
    .unwrap_err();
    assert!(
        decline_err.contains("MCP_STDIO_REGISTER_DECLINED"),
        "{decline_err}"
    );
    assert!(!registry_path.exists(), "拒绝授权时不得生成登记表文件");
}

#[tokio::test]
async fn register_persists_no_plaintext_env_and_list_unregister_work() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = RegistryTestDir::new("persist-no-env");
    let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
    let bin = create_test_executable(&tmp.0, "safe-mcp-server");

    let secret_val = "SECRET-TOKEN-VALUE-MUST-NOT-LEAK";
    let mut env = HashMap::new();
    env.insert("Z_TOKEN".to_string(), secret_val.to_string());
    env.insert(" A_MODE ".to_string(), "prod".to_string());

    let entry = register_mcp_stdio_with_confirm(
        &registry_path,
        McpStdioSpawnOptions {
            command: bin.to_string_lossy().into_owned(),
            args: Some(vec!["--mode".to_string(), "stdio".to_string()]),
            cwd: Some(tmp.0.to_string_lossy().into_owned()),
            env: Some(env.clone()),
        },
        |prepared| {
            let msg = format_register_dialog_message(prepared);
            assert!(!msg.contains(secret_val), "弹窗正文绝不可回显明文 env 值");
            assert!(msg.contains("Z_TOKEN"));
            async { true }
        },
    )
    .await
    .expect("确认后应成功登记");

    assert_eq!(entry.env_keys, vec!["A_MODE", "Z_TOKEN"]);
    assert_eq!(entry.args, vec!["--mode", "stdio"]);
    assert!(!entry.tuple_sha256.is_empty());
    assert!(!entry.registered_at.is_empty());

    let raw_json = std::fs::read_to_string(&registry_path).unwrap();
    assert!(
        !raw_json.contains(secret_val),
        "登记表文件绝不可持久化明文 env 值"
    );
    assert!(
        !raw_json.contains("prod"),
        "登记表文件绝不可持久化任何 env 值"
    );
    assert!(raw_json.contains("Z_TOKEN"));

    let listed = list_registered_mcp_stdio(&registry_path).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0], entry);
    let listed_json = serde_json::to_string(&listed).unwrap();
    assert!(!listed_json.contains(secret_val));

    // 错误哈希注销返回 false，不误删
    assert!(
        !unregister_mcp_stdio_in_registry(&registry_path, Some("0000".to_string()), None)
            .unwrap()
    );
    assert_eq!(list_registered_mcp_stdio(&registry_path).unwrap().len(), 1);

    // 按 options 注销成功并清空列表
    assert!(unregister_mcp_stdio_in_registry(
        &registry_path,
        None,
        Some(McpStdioSpawnOptions {
            command: bin.to_string_lossy().into_owned(),
            args: Some(vec!["--mode".to_string(), "stdio".to_string()]),
            cwd: Some(tmp.0.to_string_lossy().into_owned()),
            env: Some(env),
        }),
    )
    .unwrap());
    assert!(list_registered_mcp_stdio(&registry_path)
        .unwrap()
        .is_empty());
    assert!(
        !unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None)
            .unwrap()
    );
}

#[tokio::test]
async fn spawn_enforces_registry_and_rejects_tampered_4_tuples() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = RegistryTestDir::new("spawn-gate");
    std::fs::create_dir_all(tmp.0.join(".novel/audit")).unwrap();
    crate::agent_gate::set_gate_project_root(tmp.0.clone());
    crate::agent_gate::__reset_state_for_test();

    let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
    let state = McpStdioState::default();

    // 1) 未登记且不存在的虚构命令必须返回 MCP_STDIO_NOT_REGISTERED（而非 ENOENT）
    let missing_err = spawn_mcp_stdio_process_with_registry(
        &state,
        &registry_path,
        McpStdioSpawnOptions {
            command: "nonexistent-smoke-mcp-command-xyz".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
    )
    .await
    .unwrap_err();
    assert!(
        missing_err.contains("MCP_STDIO_NOT_REGISTERED"),
        "未登记虚构命令应返回 MCP_STDIO_NOT_REGISTERED：{missing_err}"
    );

    // 2) 登记真实可执行文件
    let bin = create_test_executable(&tmp.0, "registered-mcp");
    let mut env = HashMap::new();
    env.insert("MCP_ENV_KEY".to_string(), "original-secret".to_string());
    let registered_opts = McpStdioSpawnOptions {
        command: bin.to_string_lossy().into_owned(),
        args: Some(vec!["--flag".to_string(), "one".to_string()]),
        cwd: Some(tmp.0.to_string_lossy().into_owned()),
        env: Some(env.clone()),
    };
    let entry =
        register_mcp_stdio_with_confirm(&registry_path, registered_opts.clone(), |_| async {
            true
        })
        .await
        .unwrap();

    // 3) 篡改 args / cwd / env 值 / 额外 env 键 均必须返回 MCP_STDIO_NOT_REGISTERED
    let mut tampered_env = env.clone();
    tampered_env.insert("MCP_ENV_KEY".to_string(), "tampered-secret".to_string());
    for (label, tampered_opts) in [
        (
            "args",
            McpStdioSpawnOptions {
                args: Some(vec!["--flag".to_string(), "two".to_string()]),
                ..registered_opts.clone()
            },
        ),
        (
            "cwd",
            McpStdioSpawnOptions {
                cwd: None,
                ..registered_opts.clone()
            },
        ),
        (
            "env_value",
            McpStdioSpawnOptions {
                env: Some(tampered_env),
                ..registered_opts.clone()
            },
        ),
        (
            "env_absent",
            McpStdioSpawnOptions {
                env: None,
                ..registered_opts.clone()
            },
        ),
    ] {
        let err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, tampered_opts)
            .await
            .unwrap_err();
        assert!(
            err.contains("MCP_STDIO_NOT_REGISTERED"),
            "篡改 {label} 必须触发 MCP_STDIO_NOT_REGISTERED：{err}"
        );
    }

    // 4) 完全匹配登记 4 元组时放行 spawn
    let pid =
        spawn_mcp_stdio_process_with_registry(&state, &registry_path, registered_opts.clone())
            .await
            .expect("已登记且未篡改的 4 元组应允许 spawn");
    if let Some(handle) = {
        let mut children = state.children.lock().await;
        children.remove(&pid)
    } {
        let _ = terminate_child_process(&handle).await;
    }

    // 5) 按 tuple_sha256 注销后，原配置再次 spawn 也被拦截
    assert!(
        unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None)
            .unwrap()
    );
    let after_unreg =
        spawn_mcp_stdio_process_with_registry(&state, &registry_path, registered_opts)
            .await
            .unwrap_err();
    assert!(
        after_unreg.contains("MCP_STDIO_NOT_REGISTERED"),
        "{after_unreg}"
    );
}
