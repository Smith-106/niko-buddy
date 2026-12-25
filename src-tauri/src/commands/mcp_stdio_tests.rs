use std::path::PathBuf;
use tauri::Manager;

use super::*;

pub(super) async fn spawn_mcp_stdio_process(
    state: &McpStdioState,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    let missing_registry = std::env::temp_dir().join(format!(
        "nb-mcp-stdio-missing-registry-{}-{}.json",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    spawn_mcp_stdio_process_with_registry(state, &missing_registry, options).await
}

pub(super) async fn spawn_mcp_stdio_process_with_registry(
    state: &McpStdioState,
    registry_path: &Path,
    options: McpStdioSpawnOptions,
) -> Result<u32, String> {
    spawn_mcp_stdio_process_with_registry_and_emitter(state, registry_path, options, None, None)
        .await
}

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
    let completed = read_line_bounded(&mut reader, &mut partial, &mut discarding_overflow, 1024)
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
        &mut |_| {
            confirm_called = true;
            Box::pin(async { true })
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
        &mut |_| {
            gate_called = true;
            Box::pin(async { true })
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
        &mut |_| Box::pin(async { false }),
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
        &mut |prepared| {
            let msg = format_register_dialog_message(prepared);
            assert!(!msg.contains(secret_val), "弹窗正文绝不可回显明文 env 值");
            assert!(msg.contains("Z_TOKEN"));
            Box::pin(async { true })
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
        !unregister_mcp_stdio_in_registry(&registry_path, Some("0000".to_string()), None).unwrap()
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
        !unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None).unwrap()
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
        register_mcp_stdio_with_confirm(&registry_path, registered_opts.clone(), &mut |_| {
            Box::pin(async { true })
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
        unregister_mcp_stdio_in_registry(&registry_path, Some(entry.tuple_sha256), None).unwrap()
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

fn create_interactive_echo_script(dir: &Path, base_name: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let path = dir.join(format!("{base_name}.cmd"));
        let script = "@echo off\r\npowershell -NoProfile -Command \"[Console]::Out.WriteLine('{\\\"jsonrpc\\\":\\\"2.0\\\",\\\"method\\\":\\\"notifications/boot\\\"}'); [Console]::Out.Flush(); while ($null -ne ($line = [Console]::In.ReadLine())) { if ($line -like '*\\\"method\\\":\\\"echo\\\"*') { [Console]::Out.WriteLine('{\\\"jsonrpc\\\":\\\"2.0\\\",\\\"id\\\":1,\\\"result\\\":{\\\"ok\\\":true}}'); [Console]::Out.Flush(); } }\"\r\n";
        std::fs::write(&path, script).unwrap();
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(base_name);
        let script = "#!/bin/sh\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"notifications/boot\"}'\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"echo\"'*) printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}' ;;\n  esac\ndone\n";
        std::fs::write(&path, script).unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }
}

struct StdioAppLockGuard(bool);

impl Drop for StdioAppLockGuard {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(self.0);
    }
}

#[test]
fn stdio_id_visitors_and_matching_cover_all_arms() {
    use serde::de::Visitor;

    // StdioJsonRpcId helpers
    let str_id = StdioJsonRpcId::String("abc".to_string());
    assert_eq!(str_id.raw_str(), "abc");
    assert!(!str_id.matches_request_id(""));
    assert!(str_id.matches_request_id("s:abc"));
    assert!(str_id.matches_request_id("abc"));
    assert!(!str_id.matches_request_id("n:abc"));

    let prefixed_num = StdioJsonRpcId::String("n:5".to_string());
    assert!(prefixed_num.matches_request_id("n:5"));
    let prefixed_str = StdioJsonRpcId::String("s:5".to_string());
    assert!(prefixed_str.matches_request_id("s:5"));

    let num_id = StdioJsonRpcId::Number("42".to_string());
    assert_eq!(num_id.raw_str(), "42");
    assert!(num_id.matches_request_id("n:42"));
    assert!(num_id.matches_request_id("42"));
    assert!(!num_id.matches_request_id("s:42"));

    // extract_stdio_outgoing_jsonrpc_id non-object / missing id
    assert!(extract_stdio_outgoing_jsonrpc_id("not-json").is_none());
    assert!(extract_stdio_outgoing_jsonrpc_id(r#"{"method":"ping"}"#).is_none());
    assert!(extract_stdio_jsonrpc_id(r#"{"id":1,"result":{}}"#).is_some());
    assert!(extract_stdio_jsonrpc_id(r#"{"id":"x","error":{}}"#).is_some());
    assert!(extract_stdio_jsonrpc_id(r#"{"id":"x","method":"call","result":{}}"#).is_none());

    // StdioIdValue visitor branches
    for json in [
        r#"{"id":"","result":1}"#,
        r#"{"id":-7,"result":1}"#,
        r#"{"id":7,"result":1}"#,
        r#"{"id":0.0,"result":1}"#,
        r#"{"id":2.0,"result":1}"#,
        r#"{"id":2.5,"result":1}"#,
        r#"{"id":true,"result":1}"#,
        r#"{"id":null,"result":1}"#,
        r#"{"id":[1,2],"result":1}"#,
        r#"{"id":{"k":"v"},"result":1}"#,
        r#"{"id":1,"other":2,"result":1}"#,
    ] {
        let _ = extract_stdio_jsonrpc_id(json);
    }

    // Malformed JSON error propagation
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"id":[1}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"id":{"a":}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"method":[1}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"result":[1}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"error":[1}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>(r#"{"other":[1}"#).is_err());
    assert!(serde_json::from_str::<MinimalStdioId>("[]").is_err());

    struct CustomDe {
        kind: u8,
    }
    impl<'de> serde::Deserializer<'de> for CustomDe {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, v: V) -> Result<V::Value, Self::Error> {
            match self.kind {
                0 => v.visit_none(),
                1 => v.visit_f64(f64::NAN),
                2 => v.visit_f64(f64::INFINITY),
                3 => v.visit_bytes(b"bad"),
                4 => v.visit_i64(-9),
                _ => v.visit_f64(-0.0),
            }
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert!(StdioIdValue::deserialize(CustomDe { kind: 0 })
        .unwrap()
        .0
        .is_none());
    assert!(StdioIdValue::deserialize(CustomDe { kind: 1 })
        .unwrap()
        .0
        .is_none());
    assert!(StdioIdValue::deserialize(CustomDe { kind: 2 })
        .unwrap()
        .0
        .is_none());
    assert!(StdioIdValue::deserialize(CustomDe { kind: 3 }).is_err());
    assert_eq!(
        StdioIdValue::deserialize(CustomDe { kind: 4 }).unwrap().0,
        Some(StdioJsonRpcId::Number("-9".to_string()))
    );
    assert_eq!(
        StdioIdValue::deserialize(CustomDe { kind: 5 }).unwrap().0,
        Some(StdioJsonRpcId::Number("0".to_string()))
    );
    assert!(StdioIdKey::deserialize(CustomDe { kind: 3 }).is_err());
    assert!(MinimalStdioId::deserialize(CustomDe { kind: 3 }).is_err());
}

#[tokio::test]
async fn request_cancel_fail_all_pending_and_reader_invalid_utf8_branches() {
    let state = McpStdioState::default();

    // 1) Validation errors on request_mcp_stdio_payload
    let err = request_mcp_stdio_payload(&state, 1, "", r#"{"id":1}"#, None)
        .await
        .unwrap_err();
    assert!(err.contains("request_id 不能为空"), "{err}");

    let big = "x".repeat(MAX_MCP_STDIO_WRITE_BYTES + 1);
    let err = request_mcp_stdio_payload(&state, 1, "1", &big, None)
        .await
        .unwrap_err();
    assert!(err.contains("载荷体积超过上限"), "{err}");

    let err = request_mcp_stdio_payload(&state, 1, "1", r#"{"method":"ping"}"#, None)
        .await
        .unwrap_err();
    assert!(err.contains("缺少有效的 JSON-RPC id"), "{err}");

    let err = request_mcp_stdio_payload(&state, 1, "2", r#"{"id":1,"method":"ping"}"#, None)
        .await
        .unwrap_err();
    assert!(err.contains("不一致"), "{err}");

    let err = request_mcp_stdio_payload(&state, 99999, "1", r#"{"id":1,"method":"ping"}"#, None)
        .await
        .unwrap_err();
    assert!(err.contains("未找到进程"), "{err}");

    // 2) cancel_mcp_stdio_request empty / unknown pid
    assert!(!cancel_mcp_stdio_request(&state, 1, "").await.unwrap());
    assert!(!cancel_mcp_stdio_request(&state, 99999, "1").await.unwrap());

    // 3) fail_all_pending preserves existing closed_error and notifies waiters
    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx, rx) = oneshot::channel();
    {
        let mut guard = lock_recover(&pending);
        guard.waiters.insert("n:1".to_string(), (1, tx));
    }
    fail_all_pending(&pending, "first reason".to_string());
    assert_eq!(rx.await.unwrap().unwrap_err(), "first reason");
    fail_all_pending(&pending, "second reason".to_string());
    assert_eq!(
        lock_recover(&pending).closed_error.as_deref(),
        Some("first reason")
    );

    // 4) PendingStdioWaiterGuard drop removes matching token only
    let pending2 = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx2, _rx2) = oneshot::channel();
    {
        let mut guard = lock_recover(&pending2);
        guard.waiters.insert("n:7".to_string(), (100, tx2));
    }
    let _g = PendingStdioWaiterGuard {
        pending: Arc::clone(&pending2),
        request_id: Some("n:7".to_string()),
        token: 100,
    };
    drop(_g);
    assert!(lock_recover(&pending2).waiters.is_empty());

    // 5) Child with emitter + notification_sink + invalid UTF-8 line triggers reader Err branch
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "echo {\"jsonrpc\":\"2.0\",\"method\":\"note\"}"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args([
            "-c",
            "printf '{\"jsonrpc\":\"2.0\",\"method\":\"note\"}\\n'; printf '\\377\\n'",
        ]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().unwrap();
    let pid = child.id().unwrap();
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = spawn_stderr_capture(child.stderr.take().unwrap());
    let (sink_tx, mut sink_rx) = mpsc::unbounded_channel::<String>();
    let emitted = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let emitted_clone = Arc::clone(&emitted);
    let emitter: StdioEventEmitter = Arc::new(move |evt, payload| {
        lock_recover(&emitted_clone).push(format!("{evt}:{payload}"));
    });
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app: Some(emitter),
        notification_sink: Some(sink_tx),
    });
    let note = tokio::time::timeout(Duration::from_secs(3), sink_rx.recv())
        .await
        .expect("note timeout")
        .expect("note line");
    assert!(note.contains("note"), "got: {note}");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!lock_recover(&emitted).is_empty());

    // 6) Cancel prefix/ambiguity + killed/closed_error branches on request_mcp_stdio_payload
    state.children.lock().await.insert(pid, Arc::clone(&handle));
    {
        let mut guard = lock_recover(&handle.pending);
        guard.closed_error = Some("already closed".to_string());
    }
    let closed_err =
        request_mcp_stdio_payload(&state, pid, "1", r#"{"id":1,"method":"ping"}"#, Some(100))
            .await
            .unwrap_err();
    assert_eq!(closed_err, "already closed");

    {
        let mut guard = lock_recover(&handle.pending);
        guard.closed_error = None;
        let (t1, _r1) = oneshot::channel();
        let (t2, _r2) = oneshot::channel();
        let (t3, _r3) = oneshot::channel();
        guard.waiters.insert("n:5".to_string(), (1, t1));
        guard.waiters.insert("s:5".to_string(), (2, t2));
        guard.waiters.insert("s:n:9".to_string(), (3, t3));
    }
    let amb = cancel_mcp_stdio_request(&state, pid, "5")
        .await
        .unwrap_err();
    assert!(amb.contains("歧义"), "{amb}");
    assert!(cancel_mcp_stdio_request(&state, pid, "n:9").await.unwrap());
    assert!(cancel_mcp_stdio_request(&state, pid, "n:5").await.unwrap());
    assert!(cancel_mcp_stdio_request(&state, pid, "5").await.unwrap());

    handle.killed.store(true, Ordering::SeqCst);
    let killed_err =
        request_mcp_stdio_payload(&state, pid, "1", r#"{"id":1,"method":"ping"}"#, Some(100))
            .await
            .unwrap_err();
    assert!(killed_err.contains("进程已终止"), "{killed_err}");

    // stop_sync drains remaining handles cleanly
    let (tx_stop, rx_stop) = oneshot::channel();
    {
        let mut guard = lock_recover(&handle.pending);
        guard.closed_error = None;
        guard.waiters.insert("n:8".to_string(), (8, tx_stop));
    }
    state.stop_sync();
    assert!(rx_stop.await.unwrap().is_err());
    assert!(state.children.lock().await.is_empty());
}

#[test]
fn mock_runtime_ipc_covers_all_ten_mcp_stdio_commands() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let _lock_guard = StdioAppLockGuard(true);
    let tmp = RegistryTestDir::new("mock-ipc-stdio");
    std::fs::create_dir_all(tmp.0.join(".novel/audit")).unwrap();
    crate::agent_gate::set_gate_project_root(tmp.0.clone());
    crate::agent_gate::__reset_state_for_test();

    let (app, win) = build_mock_app(|b| {
        b.manage(McpStdioState::default())
            .invoke_handler(tauri::generate_handler![
                mcp_stdio_register,
                mcp_stdio_unregister,
                mcp_stdio_list_registered,
                mcp_stdio_spawn,
                mcp_stdio_write,
                mcp_stdio_request,
                mcp_stdio_cancel_request,
                mcp_stdio_read,
                mcp_stdio_cancel_read,
                mcp_stdio_kill,
            ])
    });

    // 1) Locked rejection path（在当前线程 runtime 下启用 TestLockedAppGuard，避免跨 Tokio worker 丢失 thread-local）
    {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("current-thread runtime");
        let app_handle = app.handle().clone();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let err = mcp_stdio_list_registered(app_handle)
                .await
                .expect_err("mcp_stdio_list_registered must reject when locked");
            assert!(err.contains("[app_lock]"), "got: {err}");
        });
    }
    crate::app_lock::__set_unlocked_for_test(true);

    // 2) mcp_stdio_register validation error returns before native dialog
    let reg_err = invoke_ipc_json(
        &win,
        "mcp_stdio_register",
        serde_json::json!({
            "options": {
                "command": "node",
                "env": { "NODE_OPTIONS": "--inspect" }
            }
        }),
    )
    .unwrap_err();
    assert!(reg_err.to_string().contains("禁止覆写"), "got: {reg_err}");

    // 3) List & unregister on empty registry
    let reg_path = mcp_stdio_registry_path_from(app.path().app_config_dir()).unwrap();
    if let Some(parent) = reg_path.parent() {
        let _ = std::fs::remove_file(&reg_path);
        std::fs::create_dir_all(parent).unwrap();
    }
    let list_empty = invoke_ipc_json(&win, "mcp_stdio_list_registered", serde_json::json!({}))
        .expect("list empty");
    assert!(list_empty.as_array().is_some());

    let unreg_none = invoke_ipc_json(
        &win,
        "mcp_stdio_unregister",
        serde_json::json!({ "tupleSha256": "0000", "options": null }),
    )
    .expect("unregister missing");
    assert_eq!(unreg_none, serde_json::json!(false));

    // 4) Pre-register fake interactive script directly in registry to avoid native dialog
    let script = create_interactive_echo_script(&tmp.0, "ipc-echo");
    let opts = McpStdioSpawnOptions {
        command: script.to_string_lossy().into_owned(),
        args: Some(vec![]),
        cwd: Some(tmp.0.to_string_lossy().into_owned()),
        env: None,
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let entry = rt
        .block_on(register_mcp_stdio_with_confirm(
            &reg_path,
            opts.clone(),
            &mut |_| Box::pin(async { true }),
        ))
        .expect("pre-register interactive script");
    drop(rt);

    let listed = invoke_ipc_json(&win, "mcp_stdio_list_registered", serde_json::json!({}))
        .expect("list registered");
    assert!(listed.to_string().contains(&entry.tuple_sha256));

    // 5) Spawn via IPC
    let pid_val = invoke_ipc_json(
        &win,
        "mcp_stdio_spawn",
        serde_json::json!({ "options": {
            "command": opts.command,
            "args": opts.args,
            "cwd": opts.cwd,
            "env": opts.env
        }}),
    )
    .expect("spawn registered script");
    let pid = pid_val.as_u64().expect("pid u64") as u32;

    // 6) Read boot notification via IPC (PowerShell cold-start on CI can exceed 5s)
    let boot = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": pid, "timeoutMs": 20000 }),
    )
    .expect("read boot notification");
    assert!(
        boot.to_string().contains("notifications/boot"),
        "got: {boot}"
    );

    // 7) Write raw line without trailing newline
    invoke_ipc_json(
        &win,
        "mcp_stdio_write",
        serde_json::json!({ "pid": pid, "data": r#"{"jsonrpc":"2.0","method":"noop"}"# }),
    )
    .expect("write noop");

    // 8) Request echo roundtrip via IPC
    let resp = invoke_ipc_json(
        &win,
        "mcp_stdio_request",
        serde_json::json!({
            "pid": pid,
            "requestId": "1",
            "data": r#"{"jsonrpc":"2.0","id":1,"method":"echo"}"#,
            "timeoutMs": 20000
        }),
    )
    .expect("request echo");
    assert!(
        resp.as_str().unwrap_or_default().contains("\"ok\":true"),
        "got: {resp}"
    );

    // 9) Request timeout + cancel_read + cancel_request
    let timeout_err = invoke_ipc_json(
        &win,
        "mcp_stdio_request",
        serde_json::json!({
            "pid": pid,
            "requestId": "99",
            "data": r#"{"jsonrpc":"2.0","id":99,"method":"silent"}"#,
            "timeoutMs": 80
        }),
    )
    .unwrap_err();
    assert!(
        timeout_err.to_string().contains("超时"),
        "got: {timeout_err}"
    );

    let cancel_req = invoke_ipc_json(
        &win,
        "mcp_stdio_cancel_request",
        serde_json::json!({ "pid": pid, "requestId": "99" }),
    )
    .expect("cancel request");
    assert_eq!(cancel_req, serde_json::json!(false));

    let cancel_read = invoke_ipc_json(
        &win,
        "mcp_stdio_cancel_read",
        serde_json::json!({ "pid": pid }),
    )
    .expect("cancel read");
    assert_eq!(cancel_read, serde_json::json!(true));

    // Read timeout returns null
    let read_none = invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": pid, "timeoutMs": 50 }),
    )
    .expect("read timeout");
    assert!(read_none.is_null(), "got: {read_none}");

    // 10) Kill + kill nonexistent + cancel_read nonexistent + read nonexistent
    invoke_ipc_json(&win, "mcp_stdio_kill", serde_json::json!({ "pid": pid })).expect("kill child");
    invoke_ipc_json(&win, "mcp_stdio_kill", serde_json::json!({ "pid": pid }))
        .expect("kill already removed");
    let cancel_read_missing = invoke_ipc_json(
        &win,
        "mcp_stdio_cancel_read",
        serde_json::json!({ "pid": pid }),
    )
    .expect("cancel read missing");
    assert_eq!(cancel_read_missing, serde_json::json!(false));
    assert!(invoke_ipc_json(
        &win,
        "mcp_stdio_read",
        serde_json::json!({ "pid": pid, "timeoutMs": 50 })
    )
    .is_err());

    // Cleanup registry entry created in app_config_dir
    let unreg_ok = invoke_ipc_json(
        &win,
        "mcp_stdio_unregister",
        serde_json::json!({ "tupleSha256": entry.tuple_sha256, "options": null }),
    )
    .expect("unregister entry");
    assert_eq!(unreg_ok, serde_json::json!(true));
    let _ = std::fs::remove_file(&reg_path);

    // Exercise McpStdioNotificationPayload derives
    let n = McpStdioNotificationPayload {
        pid: 7,
        line: "hi".to_string(),
    };
    let n2 = n.clone();
    assert!(format!("{n2:?}").contains("hi"));
    assert!(serde_json::to_string(&n2).unwrap().contains("\"pid\":7"));
}

#[tokio::test]
async fn wave3b_stdio_emitter_waiter_guard_and_stop_sync_edges() {
    use std::sync::atomic::AtomicUsize;

    let dir = std::env::temp_dir().join(format!(
        "nb-mcp-w3b-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let missing_reg = dir.join("missing-registry.json");

    // 1) Validation and unregistered early-exit paths in spawn_mcp_stdio_process_with_registry_and_emitter
    let state = McpStdioState::default();
    assert!(spawn_mcp_stdio_process_with_registry_and_emitter(
        &state,
        &missing_reg,
        McpStdioSpawnOptions {
            command: "   ".to_string(),
            args: None,
            cwd: None,
            env: None,
        },
        None,
        None,
    )
    .await
    .is_err());

    let mut bad_env = HashMap::new();
    bad_env.insert("LD_PRELOAD".to_string(), "/tmp/bad.so".to_string());
    assert!(spawn_mcp_stdio_process_with_registry_and_emitter(
        &state,
        &missing_reg,
        McpStdioSpawnOptions {
            command: "node".to_string(),
            args: None,
            cwd: None,
            env: Some(bad_env),
        },
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("禁止覆写"));

    assert!(spawn_mcp_stdio_process_with_registry_and_emitter(
        &state,
        &missing_reg,
        McpStdioSpawnOptions {
            command: "nonexistent-wave3b-mcp-server".to_string(),
            args: None,
            cwd: Some(dir.to_string_lossy().into_owned()),
            env: None,
        },
        None,
        None,
    )
    .await
    .unwrap_err()
    .contains("MCP_STDIO_NOT_REGISTERED"));

    // 2) PendingStdioWaiterGuard drop removes matching token and preserves mismatched token
    let pending = Arc::new(std::sync::Mutex::new(PendingStdioState::default()));
    let (tx1, _rx1) = oneshot::channel();
    {
        let mut g = lock_recover(&pending);
        g.waiters.insert("n:7".to_string(), (100, tx1));
    }
    {
        let _mismatch = PendingStdioWaiterGuard {
            pending: Arc::clone(&pending),
            request_id: Some("n:7".to_string()),
            token: 999,
        };
    }
    assert!(lock_recover(&pending).waiters.contains_key("n:7"));
    {
        let _matching = PendingStdioWaiterGuard {
            pending: Arc::clone(&pending),
            request_id: Some("n:7".to_string()),
            token: 100,
        };
    }
    assert!(!lock_recover(&pending).waiters.contains_key("n:7"));

    // 3) StdioEventEmitter receives notification payload; write_handle_stdin handles trailing newline;
    //    stop_sync drains pending waiters and sets closed_error.
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("powershell");
        c.args([
            "-NoProfile",
            "-Command",
            "[Console]::Out.WriteLine('{\"jsonrpc\":\"2.0\",\"method\":\"note\"}'); [Console]::Out.Flush(); [void][Console]::In.ReadLine()",
        ]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args([
            "-c",
            "printf '{\"jsonrpc\":\"2.0\",\"method\":\"note\"}\\n'; cat >/dev/null",
        ]);
        c
    };
    suppress_windows_console(&mut cmd);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().expect("spawn stub child");
    let pid = child.id().expect("child pid");
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = spawn_stderr_capture(child.stderr.take().unwrap());

    let emitted = Arc::new(AtomicUsize::new(0));
    let emitted_clone = Arc::clone(&emitted);
    let emitter: StdioEventEmitter = Arc::new(move |event, payload| {
        if event == MCP_STDIO_NOTIFICATION_EVENT
            && payload
                .get("line")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.contains("note"))
        {
            emitted_clone.fetch_add(1, Ordering::SeqCst);
        }
    });
    let (sink_tx, mut sink_rx) = mpsc::unbounded_channel();
    let handle = McpChildHandle::new(McpChildSpawnParts {
        pid,
        stdin,
        stdout,
        stderr,
        child,
        tree: None,
        app: Some(emitter),
        notification_sink: Some(sink_tx),
    });

    let note_line = tokio::time::timeout(Duration::from_secs(5), sink_rx.recv())
        .await
        .expect("notification timeout")
        .expect("notification line");
    assert!(note_line.contains("note"));
    assert!(emitted.load(Ordering::SeqCst) >= 1);

    write_handle_stdin(&handle, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n")
        .await
        .expect("write with newline");
    write_handle_stdin(&handle, "{\"jsonrpc\":\"2.0\",\"method\":\"ping2\"}")
        .await
        .expect("write without newline");

    let (wait_tx, wait_rx) = oneshot::channel();
    {
        let mut guard = lock_recover(&handle.pending);
        guard.waiters.insert("n:42".to_string(), (42, wait_tx));
    }
    state.children.lock().await.insert(pid, Arc::clone(&handle));
    state.stop_sync();

    let wait_res = wait_rx.await.expect("waiter must receive stop_sync error");
    assert!(wait_res.unwrap_err().contains("进程已终止"));
    assert!(lock_recover(&handle.pending).closed_error.is_some());

    // 4) Request against already-exited child cleans up or fails cleanly.
    let mut exit_cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", "exit 0"]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", "exit 0"]);
        c
    };
    suppress_windows_console(&mut exit_cmd);
    exit_cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut exit_child = exit_cmd.spawn().expect("spawn exit child");
    let exit_pid = exit_child.id().expect("exit pid");
    let exit_stdin = exit_child.stdin.take().unwrap();
    let exit_stdout = exit_child.stdout.take().unwrap();
    let exit_stderr = spawn_stderr_capture(exit_child.stderr.take().unwrap());
    let exit_handle = McpChildHandle::new(McpChildSpawnParts {
        pid: exit_pid,
        stdin: exit_stdin,
        stdout: exit_stdout,
        stderr: exit_stderr,
        child: exit_child,
        tree: None,
        app: None,
        notification_sink: None,
    });
    state
        .children
        .lock()
        .await
        .insert(exit_pid, Arc::clone(&exit_handle));
    let req_err = request_mcp_stdio_payload(
        &state,
        exit_pid,
        "1",
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        Some(3000),
    )
    .await
    .unwrap_err();
    assert!(!req_err.is_empty());
    let _ = reap_exited_children(&state).await;
    state.stop_sync();

    let _ = std::fs::remove_dir_all(&dir);
}
