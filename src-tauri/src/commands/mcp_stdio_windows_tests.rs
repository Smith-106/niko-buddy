use std::collections::BTreeMap;
use std::path::PathBuf;

use super::*;
use crate::commands::mcp_stdio_registry::ResolvedLaunchSpec;
use crate::commands::mcp_stdio_windows::{
    build_windows_search_paths, ends_with_node_invoker, find_windows_node_exe, is_batch_extension,
    is_forbidden_windows_shell, parse_npm_cmd_shim_script, resolve_windows_executable,
    resolve_windows_launch, strip_cmd_shim_dp0_prefix, try_unpack_windows_npm_shim,
    validate_unpacked_js_script, MAX_CMD_SHIM_INSPECT_BYTES,
};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-mcp-win-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn canonical_clean(path: &Path) -> PathBuf {
    crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
        &std::fs::canonicalize(path).unwrap(),
    )
}

#[test]
fn windows_launch_rejects_cmd_and_command_com() {
    let tmp = TempDir::new("reject-shell");
    for shell in [
        "cmd",
        "CMD",
        "cmd.exe",
        "CMD.EXE",
        r"C:\Windows\System32\cmd.exe",
        "command.com",
        "COMMAND.COM",
        "C:cmd",
        "C:cmd.exe",
        "C:COMMAND.COM",
        "C:cmd.exe::$DATA",
        "C:cmd.exe .",
    ] {
        assert!(
            is_forbidden_windows_shell(shell),
            "is_forbidden_windows_shell 必须识别 {shell}"
        );
        let err = resolve_windows_launch(
            shell,
            &["/c".into(), "echo".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err.contains("禁止直接调用"),
            "必须拒绝直接调用 {shell}：{err}"
        );
    }

    // 非 shell 的盘符相对路径同样必须被拒绝
    let drive_rel_err = resolve_windows_launch(
        "C:mcp-tool.exe",
        &["--safe".into()],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .unwrap_err();
    assert!(
        drive_rel_err.contains("盘符相对路径"),
        "盘符相对路径必须被拒绝：{drive_rel_err}"
    );
}

#[test]
fn windows_launch_prefers_exe_over_cmd() {
    let tmp = TempDir::new("prefer-exe");
    let exe_path = tmp.0.join("mcp-tool.exe");
    let cmd_path = tmp.0.join("mcp-tool.cmd");
    std::fs::write(&exe_path, b"fake-exe").unwrap();
    std::fs::write(&cmd_path, "@echo off\r\n").unwrap();

    let spec = resolve_windows_launch(
        "mcp-tool",
        &["--flag".into(), "a&b".into()],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .expect("应优先解析直接 .exe");
    assert_eq!(spec.program, canonical_clean(&exe_path));
    assert_eq!(spec.args, vec!["--flag", "a&b"]);
}

#[test]
fn windows_launch_unpacks_npx_cmd_to_node_and_npx_cli_js() {
    let tmp = TempDir::new("unpack-npx");
    let node_exe = tmp.0.join("node.exe");
    let npx_cmd = tmp.0.join("npx.cmd");
    let npx_cli = tmp
        .0
        .join("node_modules")
        .join("npm")
        .join("bin")
        .join("npx-cli.js");
    std::fs::create_dir_all(npx_cli.parent().unwrap()).unwrap();
    std::fs::write(&node_exe, b"fake-node").unwrap();
    std::fs::write(&npx_cmd, "@ECHO OFF\r\n").unwrap();
    std::fs::write(&npx_cli, "console.log('ok');\n").unwrap();

    let spec = resolve_windows_launch(
        "npx",
        &[
            "-y".into(),
            "@modelcontextprotocol/server-memory".into(),
            "--tag=a&b".into(),
        ],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .expect("npx.cmd 应拆包为 node.exe + npx-cli.js 直启");
    assert_eq!(spec.program, canonical_clean(&node_exe));
    assert_eq!(spec.args.len(), 4);
    assert!(
        spec.args[0].to_ascii_lowercase().ends_with("npx-cli.js"),
        "首参应为 npx-cli.js：{}",
        spec.args[0]
    );
    assert_eq!(
        &spec.args[1..],
        &[
            "-y".to_string(),
            "@modelcontextprotocol/server-memory".to_string(),
            "--tag=a&b".to_string(),
        ][..]
    );
}

#[test]
fn windows_launch_unpacks_standard_npm_cmd_shim() {
    let tmp = TempDir::new("unpack-shim");
    let node_exe = tmp.0.join("node.exe");
    let shim_cmd = tmp.0.join("mcp-memory.cmd");
    let entry_js = tmp
        .0
        .join("node_modules")
        .join("@modelcontextprotocol")
        .join("server-memory")
        .join("dist")
        .join("index.js");
    std::fs::create_dir_all(entry_js.parent().unwrap()).unwrap();
    std::fs::write(&node_exe, b"fake-node").unwrap();
    std::fs::write(&entry_js, "console.log('memory');\n").unwrap();
    std::fs::write(
        &shim_cmd,
        "@ECHO off\r\nSET dp0=%~dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@modelcontextprotocol\\server-memory\\dist\\index.js\" %*\r\n",
    )
    .unwrap();

    let spec = resolve_windows_launch(
        "mcp-memory",
        &["--stdio".into()],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .expect("标准 npm cmd-shim 应拆包为 node.exe + JS");
    assert_eq!(spec.program, canonical_clean(&node_exe));
    assert!(spec.args[0].to_ascii_lowercase().ends_with("index.js"));
    assert_eq!(&spec.args[1..], &["--stdio".to_string()][..]);
}

#[test]
fn windows_launch_rejects_batch_metachars_when_cmd_cannot_be_unpacked() {
    let tmp = TempDir::new("batch-metachars");
    let custom_cmd = tmp.0.join("custom-mcp.cmd");
    std::fs::write(&custom_cmd, "@echo off\r\necho custom %*\r\n").unwrap();

    let ok = resolve_windows_launch(
        "custom-mcp",
        &["--mode".into(), "stdio".into()],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .expect("安全参数应允许直接调用批处理（不手拼 cmd /c）");
    assert_eq!(ok.program, canonical_clean(&custom_cmd));
    assert_eq!(ok.args, vec!["--mode", "stdio"]);

    for bad_arg in [
        "a&whoami", "a|b", "a<b", "a>b", "a^b", "%PATH%", "!VAR!", "a\"b", "(a)", "a;b", "a`b",
        "a\tb",
    ] {
        let err = resolve_windows_launch(
            "custom-mcp",
            &[bad_arg.to_string()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err.contains("批处理禁用字符"),
            "批处理参数含 {bad_arg:?} 必须被拒：{err}"
        );
    }

    // 无法拆包的批处理路径本身含元字符也必须被拒
    let bad_dir = tmp.0.join("dir(1)");
    std::fs::create_dir_all(&bad_dir).unwrap();
    let bad_cmd = bad_dir.join("custom-bad.cmd");
    std::fs::write(&bad_cmd, "@echo off\r\necho custom %*\r\n").unwrap();
    let err_path = resolve_windows_launch(
        &bad_cmd.to_string_lossy(),
        &["--safe".into()],
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .unwrap_err();
    assert!(
        err_path.contains("批处理禁用字符"),
        "批处理路径含元字符必须被拒：{err_path}"
    );
}

#[test]
fn windows_launch_rejects_batch_extension_suffix_and_ads_bypass() {
    let tmp = TempDir::new("batch-bypass");
    let custom_cmd = tmp.0.join("custom-mcp.cmd");
    std::fs::write(&custom_cmd, "@echo off\r\necho custom %*\r\n").unwrap();

    for disguised in [
        "custom-mcp.cmd.",
        "custom-mcp.cmd .",
        "custom-mcp.cmd::$DATA",
        "C:custom-mcp.BAT::$DATA",
    ] {
        assert!(
            is_batch_extension(Path::new(disguised)),
            "is_batch_extension 必须识别伪装批处理后缀：{disguised}"
        );
    }

    let full_dot = format!("{}.", custom_cmd.display());
    let full_space_dot = format!("{} .", custom_cmd.display());
    let full_ads = format!("{}::$DATA", custom_cmd.display());
    for variant in [
        "custom-mcp.cmd.",
        "custom-mcp.cmd .",
        "custom-mcp.cmd::$DATA",
        full_dot.as_str(),
        full_space_dot.as_str(),
        full_ads.as_str(),
    ] {
        let err = resolve_windows_launch(
            variant,
            &["a&whoami".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err.contains("非法 NTFS 数据流或尾部点/空格") || err.contains("批处理禁用字符"),
            "伪装批处理路径 {variant:?} 带元字符参数必须被拦截：{err}"
        );
    }

    // 若当前环境具备创建文件符号链接权限，同步验证符号链接指向 .cmd / cmd.exe 的规范目标拦截。
    let alias_to_cmd = tmp.0.join("alias-batch.exe");
    if std::os::windows::fs::symlink_file(&custom_cmd, &alias_to_cmd).is_ok() {
        let err = resolve_windows_launch(
            &alias_to_cmd.to_string_lossy(),
            &["a&whoami".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err.contains("批处理禁用字符"),
            "指向 .cmd 的 .exe 符号链接必须经规范路径触发批处理元字符拦截：{err}"
        );
    }

    let fake_cmd_exe = tmp.0.join("cmd.exe");
    std::fs::write(&fake_cmd_exe, b"fake-cmd").unwrap();
    let alias_to_shell = tmp.0.join("innocent.exe");
    if std::os::windows::fs::symlink_file(&fake_cmd_exe, &alias_to_shell).is_ok() {
        let err = resolve_windows_launch(
            &alias_to_shell.to_string_lossy(),
            &["/c".into(), "echo".into()],
            Some(tmp.0.as_os_str()),
            &tmp.0,
        )
        .unwrap_err();
        assert!(
            err.contains("禁止直接调用"),
            "指向 cmd.exe 的符号链接必须经规范路径被拒绝：{err}"
        );
    }
}

#[test]
fn build_windows_search_paths_uses_host_env_only() {
    // 函数不再接受外部 env_override，只使用宿主 PATH / APPDATA / USERPROFILE。
    let search = build_windows_search_paths();
    if let Some(host_path) = std::env::var_os("PATH") {
        if !host_path.is_empty() {
            let joined = search.expect("host PATH should yield non-empty search paths");
            let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
            assert!(!dirs.is_empty());
        }
    }
}

#[tokio::test]
async fn windows_unpacked_cmd_shim_binds_shim_and_target_script_in_tuple_hash() {
    let _serial = crate::agent_gate::gate_test_serial_async().await;
    let tmp = TempDir::new("shim-tuple-bind");
    let node_exe = tmp.0.join("node.exe");
    let shim_a = tmp.0.join("mcp-memory.cmd");
    let shim_b = tmp.0.join("mcp-memory-alt.cmd");
    let dist_dir = tmp.0.join("node_modules").join("server").join("dist");
    let entry_js = dist_dir.join("index.js");
    let evil_js = dist_dir.join("evil.js");
    std::fs::create_dir_all(&dist_dir).unwrap();
    std::fs::write(&node_exe, b"fake-node").unwrap();
    std::fs::write(&entry_js, "console.log('good');\n").unwrap();
    std::fs::write(&evil_js, "console.log('evil');\n").unwrap();

    let shim_body = |rel_js: &str| {
        format!("@ECHO off\r\nSET dp0=%~dp0\r\n\"%_prog%\" \"%dp0%\\{rel_js}\" %*\r\n")
    };
    std::fs::write(&shim_a, shim_body(r"node_modules\server\dist\index.js")).unwrap();
    std::fs::write(&shim_b, shim_body(r"node_modules\server\dist\index.js")).unwrap();

    // 1) 不同 .cmd shim 即使拆包为相同 node.exe 与同一 index.js，其 shim 身份也必须不同。
    let user_args = vec!["--stdio".to_string()];
    let spec_a =
        resolve_windows_launch("mcp-memory", &user_args, Some(tmp.0.as_os_str()), &tmp.0).unwrap();
    let spec_b = resolve_windows_launch(
        "mcp-memory-alt",
        &user_args,
        Some(tmp.0.as_os_str()),
        &tmp.0,
    )
    .unwrap();
    assert_eq!(spec_a.shim, Some(canonical_clean(&shim_a)));
    assert_eq!(spec_b.shim, Some(canonical_clean(&shim_b)));

    let sorted_env = BTreeMap::new();
    let resolved_a = ResolvedLaunchSpec {
        program: spec_a.program.clone(),
        shim: spec_a.shim.clone(),
        args: spec_a.args.clone(),
    };
    let resolved_b = ResolvedLaunchSpec {
        program: spec_b.program.clone(),
        shim: spec_b.shim.clone(),
        args: spec_b.args.clone(),
    };
    // 即便使用相同的 command 字符串与同一 index.js，仅 shim 路径不同时哈希也必须不同。
    let (_, hash_a) =
        compute_resolved_launch_tuple_sha256("same-cmd", &resolved_a, None, &sorted_env);
    let (_, hash_b) =
        compute_resolved_launch_tuple_sha256("same-cmd", &resolved_b, None, &sorted_env);
    assert_ne!(
        hash_a, hash_b,
        "不同的 .cmd shim 路径必须产生不同的 tuple_sha256"
    );

    // 2) 通过登记表注册 shim_a：元数据 entry.args 保持用户原始参数 ["--stdio"]，同时 tuple_sha256 绑定拆包脚本。
    let registry_path = tmp.0.join(".rust-internal").join("mcp-stdio-registry.json");
    let state = McpStdioState::default();
    let opts = McpStdioSpawnOptions {
        command: shim_a.to_string_lossy().into_owned(),
        args: Some(user_args.clone()),
        cwd: Some(tmp.0.to_string_lossy().into_owned()),
        env: None,
    };
    let entry = register_mcp_stdio_with_confirm(&registry_path, opts.clone(), &mut |_| {
        Box::pin(async { true })
    })
    .await
    .expect("shim 应成功登记");
    assert_eq!(entry.args, user_args, "登记元数据 args 应保留用户输入参数");
    assert_eq!(entry.program, canonical_clean(&node_exe).to_string_lossy());

    // 3) 篡改 shim_a 内部指向 evil.js（保持 command / node.exe / .cmd 路径 / args / cwd 不变），spawn 必须拒收。
    std::fs::write(&shim_a, shim_body(r"node_modules\server\dist\evil.js")).unwrap();
    let err = spawn_mcp_stdio_process_with_registry(&state, &registry_path, opts)
        .await
        .expect_err("篡改 .cmd 拆包目标 JS 后必须因 tuple_sha256 失配被拒");
    assert!(
        err.contains("MCP_STDIO_NOT_REGISTERED"),
        "篡改 .cmd 目标脚本应返回 MCP_STDIO_NOT_REGISTERED：{err}"
    );
}

#[test]
fn mcp_stdio_stop_sync_is_non_blocking_on_empty_state() {
    let state = McpStdioState::default();
    state.stop_sync();
}

#[test]
fn mcp_stdio_env_allowlist_strips_host_secrets() {
    let sample = vec![
        ("PATH".to_string(), "/usr/bin".to_string()),
        ("HOME".to_string(), "/home/user".to_string()),
        ("SystemRoot".to_string(), "C:\\Windows".to_string()),
        ("COMSPEC".to_string(), "cmd.exe".to_string()),
        ("OPENAI_API_KEY".to_string(), "sk-secret".to_string()),
        ("ANTHROPIC_API_KEY".to_string(), "sk-ant-secret".to_string()),
        ("GITHUB_TOKEN".to_string(), "ghp_secret".to_string()),
    ];
    let kept = collect_safe_inherited_env_from(sample.into_iter());
    let keys: Vec<String> = kept.into_iter().map(|(k, _)| k).collect();
    assert!(keys.contains(&"PATH".to_string()));
    assert!(keys.contains(&"HOME".to_string()));
    assert!(keys.contains(&"SystemRoot".to_string()));
    assert!(keys.contains(&"COMSPEC".to_string()));
    assert!(!keys.contains(&"OPENAI_API_KEY".to_string()));
    assert!(!keys.contains(&"ANTHROPIC_API_KEY".to_string()));
    assert!(!keys.contains(&"GITHUB_TOKEN".to_string()));
}

#[tokio::test]
async fn mcp_stdio_cancel_read_notifies_pending_waiter() {
    let cancel_read = Arc::new(Notify::new());
    let cancel_fut = cancel_read.notified();
    tokio::pin!(cancel_fut);
    let notify_clone = Arc::clone(&cancel_read);
    let woken = tokio::select! {
        biased;
        _ = &mut cancel_fut => true,
        _ = async {
            tokio::task::yield_now().await;
            notify_clone.notify_waiters();
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        } => false,
    };
    assert!(woken, "cancel_read.notify_waiters 应立即唤醒挂起读取");
}

#[test]
fn w3c_windows_shim_parsing_and_validation_helpers() {
    assert!(ends_with_node_invoker("title x & \"%_prog%\""));
    assert!(ends_with_node_invoker("cmd1|node.exe"));
    assert!(!ends_with_node_invoker("python.exe"));
    assert!(!ends_with_node_invoker("fake_node.exe"));

    assert_eq!(
        strip_cmd_shim_dp0_prefix(r"%dp0%\node_modules\a.js"),
        Some(r"node_modules\a.js")
    );
    assert_eq!(strip_cmd_shim_dp0_prefix("%dp0%"), None);
    assert_eq!(strip_cmd_shim_dp0_prefix("node_modules\\a.js"), None);

    // parse_npm_cmd_shim_script reject paths
    assert_eq!(parse_npm_cmd_shim_script("echo hello\r\n"), None);
    assert_eq!(
        parse_npm_cmd_shim_script("node \"%dp0%\\a.js\"%*\r\n"),
        None
    );
    assert_eq!(parse_npm_cmd_shim_script("node %dp0%\\a.js\" %*\r\n"), None);
    assert_eq!(
        parse_npm_cmd_shim_script("python \"%dp0%\\a.js\" %*\r\n"),
        None
    );
    assert_eq!(parse_npm_cmd_shim_script("node \"plain.js\" %*\r\n"), None);

    // validate_unpacked_js_script reject paths
    let tmp = TempDir::new("validate-js");
    assert!(validate_unpacked_js_script(&tmp.0, "").is_none());
    assert!(validate_unpacked_js_script(&tmp.0, "bad%path.js").is_none());
    assert!(validate_unpacked_js_script(&tmp.0, "../escape.js").is_none());
    assert!(validate_unpacked_js_script(&tmp.0, r"C:\abs\a.js").is_none());
    assert!(validate_unpacked_js_script(&tmp.0, "run.py").is_none());
    assert!(validate_unpacked_js_script(&tmp.0, "missing.js").is_none());

    let ok_js = tmp.0.join("ok.mjs");
    std::fs::write(&ok_js, "export default 1;\n").unwrap();
    assert!(validate_unpacked_js_script(&tmp.0, "ok.mjs").is_some());

    let link_js = tmp.0.join("link.js");
    if std::os::windows::fs::symlink_file(&ok_js, &link_js).is_ok() {
        assert!(validate_unpacked_js_script(&tmp.0, "link.js").is_none());
    }

    let qm_dir = tmp.0.join("QM");
    std::fs::create_dir_all(&qm_dir).unwrap();
    let qm_js = qm_dir.join("evil.js");
    std::fs::write(&qm_js, "1").unwrap();
    assert!(validate_unpacked_js_script(&tmp.0, r"QM\evil.js").is_none());
}

#[test]
fn w3c_windows_npm_unpack_and_executable_resolution_branches() {
    let tmp = TempDir::new("win-resolve");
    let bin_dir = tmp.0.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();

    // find_windows_node_exe: missing everywhere -> None, fallback via search_paths -> Some
    let empty_dir = tmp.0.join("empty");
    std::fs::create_dir_all(&empty_dir).unwrap();
    assert!(find_windows_node_exe(&empty_dir, Some(empty_dir.as_os_str()), &tmp.0).is_none());
    let alt_node = bin_dir.join("node.exe");
    std::fs::write(&alt_node, b"fake-node").unwrap();
    assert_eq!(
        find_windows_node_exe(&empty_dir, Some(bin_dir.as_os_str()), &tmp.0),
        Some(canonical_clean(&alt_node))
    );

    // try_unpack_windows_npm_shim: npm.cmd -> npm-cli.js, oversized shim -> None, missing node -> None
    let npm_cmd = tmp.0.join("npm.cmd");
    let npm_cli = tmp
        .0
        .join("node_modules")
        .join("npm")
        .join("bin")
        .join("npm-cli.js");
    std::fs::create_dir_all(npm_cli.parent().unwrap()).unwrap();
    std::fs::write(&npm_cmd, "@echo off\r\n").unwrap();
    std::fs::write(&npm_cli, "console.log('npm');\n").unwrap();
    let unpacked = try_unpack_windows_npm_shim(
        &npm_cmd,
        &["--version".to_string()],
        Some(bin_dir.as_os_str()),
        &tmp.0,
    )
    .expect("npm.cmd should unpack");
    assert_eq!(unpacked.program, canonical_clean(&alt_node));
    assert!(unpacked.args[0]
        .to_ascii_lowercase()
        .ends_with("npm-cli.js"));

    let big_cmd = tmp.0.join("big.cmd");
    std::fs::write(
        &big_cmd,
        vec![b'x'; (MAX_CMD_SHIM_INSPECT_BYTES + 16) as usize],
    )
    .unwrap();
    assert!(
        try_unpack_windows_npm_shim(&big_cmd, &[], Some(bin_dir.as_os_str()), &tmp.0).is_none()
    );

    // resolve_windows_executable: relative path with sep + ext, missing with/without ext, extensionless relative
    let sub_dir = tmp.0.join("sub");
    std::fs::create_dir_all(&sub_dir).unwrap();
    let rel_exe = sub_dir.join("helper.exe");
    std::fs::write(&rel_exe, b"fake").unwrap();
    let resolved_rel =
        resolve_windows_executable(r"sub\helper.exe", Some(empty_dir.as_os_str()), &tmp.0)
            .expect("relative exe with sep");
    assert_eq!(resolved_rel.canonical, canonical_clean(&rel_exe));

    let resolved_no_ext =
        resolve_windows_executable(r"sub\helper", Some(empty_dir.as_os_str()), &tmp.0)
            .expect("extensionless relative exe");
    assert_eq!(resolved_no_ext.canonical, canonical_clean(&rel_exe));

    assert!(
        resolve_windows_executable(r"sub\missing.exe", Some(empty_dir.as_os_str()), &tmp.0)
            .is_err()
    );
    assert!(
        resolve_windows_executable("missing.exe", Some(empty_dir.as_os_str()), &tmp.0).is_err()
    );
    assert!(
        resolve_windows_executable(r"sub\missing", Some(empty_dir.as_os_str()), &tmp.0).is_err()
    );
    assert!(resolve_windows_executable("missing", Some(empty_dir.as_os_str()), &tmp.0).is_err());
}
