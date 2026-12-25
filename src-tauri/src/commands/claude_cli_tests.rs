use super::*;
use std::path::{Path, PathBuf};
use tauri::{Listener, Manager};
use tokio::sync::Notify;

pub(super) async fn do_claude_cli_spawn<E: CliEmitter>(
    state: &ClaudeCliState,
    emitter: E,
    params: ClaudeCliSpawnParams,
) -> Result<(), String> {
    do_claude_cli_spawn_dyn(state, Arc::new(emitter), params).await
}

pub(super) async fn do_claude_cli_spawn_with_binary<E: CliEmitter>(
    state: &ClaudeCliState,
    emitter: E,
    params: ClaudeCliSpawnParams,
    turns: Vec<ClaudeCliTurn>,
    input_mode: ClaudeCliInputMode,
    claude: PathBuf,
) -> Result<(), String> {
    do_claude_cli_spawn_with_binary_dyn(state, Arc::new(emitter), params, turns, input_mode, claude)
        .await
}

pub(super) async fn write_claude_cli_stdin(
    mut child: Child,
    input_mode: &ClaudeCliInputMode,
    turns: &[(String, Vec<serde_json::Value>)],
    debug_spec: &ClaudeLaunchDebugSpec<'_>,
) -> Result<Child, String> {
    let stdin = child.stdin.take().ok_or_msg("Missing stdin handle")?;
    write_claude_cli_stdin_with(stdin, child, input_mode, turns, debug_spec).await
}

pub(super) async fn write_claude_cli_stdin_with<W: tokio::io::AsyncWrite + Unpin + Send>(
    mut stdin: W,
    child: Child,
    input_mode: &ClaudeCliInputMode,
    turns: &[(String, Vec<serde_json::Value>)],
    debug_spec: &ClaudeLaunchDebugSpec<'_>,
) -> Result<Child, String> {
    match input_mode {
        ClaudeCliInputMode::StreamJson => {
            let mut payload = Vec::with_capacity(turns.len().saturating_mul(256));
            for (role, content) in turns {
                let event = serde_json::json!({
                    "type": role,
                    "message": {
                        "role": role,
                        "content": content,
                    }
                });
                serde_json::to_writer(&mut payload, &event)
                    .ctx("Failed to serialize claude stream-json turn")?;
                payload.push(b'\n');
            }
            if let Err(error) = stdin.write_all(&payload).await {
                let launch_debug = debug_spec.build_lazy().await;
                return Err(collect_startup_io_failure(
                    child,
                    "write to claude stdin",
                    error,
                    &launch_debug,
                )
                .await);
            }
        }
        ClaudeCliInputMode::TextStdin(prompt) => {
            if let Err(error) = stdin.write_all(prompt.as_bytes()).await {
                let launch_debug = debug_spec.build_lazy().await;
                return Err(collect_startup_io_failure(
                    child,
                    "write to claude stdin",
                    error,
                    &launch_debug,
                )
                .await);
            }
        }
    }
    if let Err(error) = stdin.flush().await {
        let launch_debug = debug_spec.build_lazy().await;
        return Err(
            collect_startup_io_failure(child, "flush claude stdin", error, &launch_debug).await,
        );
    }
    drop(stdin);
    Ok(child)
}

pub(super) fn emit_claude_cli_done<E: CliEmitter>(
    emitter_task: &E,
    stream_id_task: &str,
    stderr_text: String,
    timeout_hit: &AtomicBool,
    stdout_overflowed: bool,
    exit_code: Option<i32>,
    io_error: Option<&str>,
) {
    emit_claude_cli_done_dyn(
        emitter_task,
        stream_id_task,
        stderr_text,
        timeout_hit,
        stdout_overflowed,
        exit_code,
        io_error,
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_claude_output_task_with_limit<E, R1, R2>(
    state: &ClaudeCliState,
    emitter_task: E,
    stream_id_task: String,
    stdout: R1,
    stderr: R2,
    saw_startup_output: Arc<AtomicBool>,
    startup_timed_out: Arc<AtomicBool>,
    stdout_limit_bytes: usize,
) where
    E: CliEmitter,
    R1: tokio::io::AsyncRead + Unpin + Send + 'static,
    R2: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    spawn_claude_output_task_with_limit_dyn(
        state,
        Arc::new(emitter_task),
        stream_id_task,
        Box::new(stdout),
        Box::new(stderr),
        saw_startup_output,
        startup_timed_out,
        Arc::new(AtomicBool::new(false)),
        stdout_limit_bytes,
    );
}

pub(super) fn spawn_claude_output_task<E, R1, R2>(
    state: &ClaudeCliState,
    emitter_task: E,
    stream_id_task: String,
    stdout: R1,
    stderr: R2,
    saw_startup_output: Arc<AtomicBool>,
    startup_timed_out: Arc<AtomicBool>,
) where
    E: CliEmitter,
    R1: tokio::io::AsyncRead + Unpin + Send + 'static,
    R2: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    spawn_claude_output_task_with_limit(
        state,
        emitter_task,
        stream_id_task,
        stdout,
        stderr,
        saw_startup_output,
        startup_timed_out,
        CLAUDE_STDOUT_LIMIT_BYTES,
    );
}

// ── Cross-platform test helpers ────────────────────────────────────────

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-buddy-claude-cli-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn write_fake_script(dir: &Path, stem: &str, win_body: &str, unix_body: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = unix_body;
        let path = dir.join(format!("{stem}.cmd"));
        std::fs::write(&path, win_body).expect("write fake .cmd script");
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = win_body;
        let path = dir.join(format!("{stem}.sh"));
        std::fs::write(&path, unix_body).expect("write fake .sh script");
        let mut perms = std::fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod script");
        path
    }
}

fn spawn_sleep_child() -> Child {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sleep");
        c.arg("5");
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure_isolated_process_group(cmd.as_std_mut());
    cmd.spawn().expect("spawn sleep child")
}

fn spawn_shell_child(win_cmd: &str, unix_cmd: &str) -> Child {
    #[cfg(windows)]
    let mut cmd = {
        let _ = unix_cmd;
        let mut c = Command::new("cmd");
        c.args(["/C", win_cmd]);
        suppress_windows_console(&mut c);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let _ = win_cmd;
        let mut c = Command::new("sh");
        c.args(["-c", unix_cmd]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd.spawn().expect("spawn shell child")
}

fn parse_msgs(v: serde_json::Value) -> Vec<ClaudeMessage> {
    serde_json::from_value(v).expect("deserialize ClaudeMessage list")
}

type DoneRecord = (String, Option<i32>, String);

#[derive(Clone, Default)]
struct MockCliEmitter {
    data: Arc<std::sync::Mutex<Vec<(String, String)>>>,
    done: Arc<std::sync::Mutex<Vec<DoneRecord>>>,
    notify: Arc<Notify>,
}

impl CliEmitter for MockCliEmitter {
    fn emit_data(&self, stream_id: &str, data: String) {
        self.data
            .lock()
            .expect("data lock")
            .push((stream_id.to_string(), data));
    }

    fn emit_done(&self, stream_id: &str, code: Option<i32>, stderr: String) {
        self.done
            .lock()
            .expect("done lock")
            .push((stream_id.to_string(), code, stderr));
        self.notify.notify_waiters();
    }
}

// ── Existing unit tests (migrated from inline mod tests) ───────────────

#[test]
fn claude_content_blocks_maps_frontend_image_blocks_to_anthropic_shape() {
    let content: ClaudeContent = serde_json::from_value(serde_json::json!([
        { "type": "text", "text": "describe this" },
        { "type": "image", "mediaType": "image/png", "dataBase64": "abc123" }
    ]))
    .expect("content block payload should deserialize");

    let blocks = claude_content_blocks(&content);

    assert_eq!(
        blocks,
        vec![
            serde_json::json!({ "type": "text", "text": "describe this" }),
            serde_json::json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/png",
                    "data": "abc123",
                },
            }),
        ]
    );
}

#[test]
fn system_text_drops_images_before_inlining_preamble() {
    let content: ClaudeContent = serde_json::from_value(serde_json::json!([
        { "type": "text", "text": "system rule" },
        { "type": "image", "mediaType": "image/png", "dataBase64": "abc123" }
    ]))
    .expect("content block payload should deserialize");

    assert_eq!(claude_content_text_only(&content), "system rule");
}

#[test]
fn claude_args_do_not_isolate_local_config_by_default() {
    let args = build_claude_cli_args("sonnet", false, None, None, &ClaudeCliInputMode::StreamJson)
        .expect("valid cli args");

    assert!(args.contains(&"--model".to_string()));
    assert!(args.contains(&"sonnet".to_string()));
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--input-format" && pair[1] == "stream-json"));
    assert!(!args.contains(&"--setting-sources".to_string()));
    assert!(!args.contains(&"--strict-mcp-config".to_string()));
    assert!(!args.contains(&"--disable-slash-commands".to_string()));
}

#[test]
fn claude_args_include_partial_messages_so_long_generations_stream_tokens() {
    let isolated = build_claude_cli_args(
        "sonnet",
        true,
        None,
        Some(Path::new("ignored")),
        &ClaudeCliInputMode::StreamJson,
    )
    .expect("valid isolated cli args");
    let plain = build_claude_cli_args("sonnet", false, None, None, &ClaudeCliInputMode::StreamJson)
        .expect("valid plain cli args");
    let text_stdin = build_claude_cli_args(
        "sonnet",
        false,
        None,
        None,
        &ClaudeCliInputMode::TextStdin("hi".to_string()),
    )
    .expect("valid text-stdin cli args");
    for (label, args) in [
        ("isolated", &isolated),
        ("plain", &plain),
        ("text-stdin", &text_stdin),
    ] {
        assert!(
            args.contains(&"--include-partial-messages".to_string()),
            "{label} args must include --include-partial-messages, got {args:?}"
        );
    }
}

#[test]
fn claude_args_can_isolate_user_config_tools_and_mcp() {
    let temp = TempFileGuard::write_json("niko-buddy-claude-cli-test", EMPTY_MCP_CONFIG_JSON)
        .expect("temporary mcp config");
    let expected_path = temp.path().to_string_lossy().to_string();
    let args = build_claude_cli_args(
        "sonnet",
        true,
        None,
        Some(temp.path()),
        &ClaudeCliInputMode::StreamJson,
    )
    .expect("valid isolated cli args");

    assert!(!args.contains(&"--setting-sources".to_string()));
    assert!(args.contains(&"--strict-mcp-config".to_string()));
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--mcp-config" && pair[1] == expected_path));
    assert!(args.contains(&"--disable-slash-commands".to_string()));
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--tools" && pair[1].is_empty()));
    assert!(args.contains(&"--no-session-persistence".to_string()));
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--prompt-suggestions" && pair[1] == "false"));
}

#[test]
fn claude_args_skip_model_flag_when_model_is_empty() {
    let args = build_claude_cli_args("", false, None, None, &ClaudeCliInputMode::StreamJson)
        .expect("valid empty-model cli args");
    assert!(!args.contains(&"--model".to_string()));
}

#[test]
fn claude_args_include_json_schema_when_provided() {
    let schema =
        serde_json::json!({ "type": "object", "properties": { "ok": { "type": "boolean" } } });
    let args = build_claude_cli_args(
        "sonnet",
        false,
        Some(&schema),
        None,
        &ClaudeCliInputMode::StreamJson,
    )
    .expect("valid schema cli args");

    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--json-schema" && pair[1].contains("\"type\":\"object\"")));
}

#[test]
fn claude_args_text_stdin_uses_text_input_format() {
    let args = build_claude_cli_args(
        "sonnet",
        false,
        None,
        None,
        &ClaudeCliInputMode::TextStdin("Reply with OK only.".to_string()),
    )
    .expect("valid text-stdin cli args");

    assert!(args.len() >= 5);
    assert_eq!(args[0], "-p");
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--input-format" && pair[1] == "text"));
    assert!(args.contains(&"--output-format".to_string()));
    assert!(args.contains(&"stream-json".to_string()));
}

#[test]
fn prepare_claude_cli_launch_writes_temp_mcp_config_for_isolation() {
    let launch = prepare_claude_cli_launch("sonnet", true, None, &ClaudeCliInputMode::StreamJson)
        .expect("isolated launch config");

    assert_eq!(launch.temp_files.len(), 1);
    let path = launch.temp_files[0].path();
    assert!(path.exists());
    assert_eq!(
        std::fs::read(path).expect("temp mcp config readable"),
        EMPTY_MCP_CONFIG_JSON
    );
    assert!(launch
        .args
        .windows(2)
        .any(|pair| pair[0] == "--mcp-config" && pair[1] == path.to_string_lossy()));
}

#[test]
fn select_claude_cli_input_mode_prefers_single_text_only_user_turn() {
    let mode = select_claude_cli_input_mode(&[(
        "user".to_string(),
        vec![
            serde_json::json!({ "type": "text", "text": "prefix " }),
            serde_json::json!({ "type": "text", "text": "suffix" }),
        ],
    )]);

    if cfg!(windows) {
        assert_eq!(mode, ClaudeCliInputMode::StreamJson);
    } else {
        assert_eq!(
            mode,
            ClaudeCliInputMode::TextStdin("prefix suffix".to_string())
        );
    }
}

#[test]
fn select_claude_cli_input_mode_keeps_stream_json_for_multi_turn_or_non_text_content() {
    let multi_turn = select_claude_cli_input_mode(&[
        (
            "user".to_string(),
            vec![serde_json::json!({ "type": "text", "text": "hi" })],
        ),
        (
            "assistant".to_string(),
            vec![serde_json::json!({ "type": "text", "text": "hello" })],
        ),
    ]);
    let image_turn = select_claude_cli_input_mode(&[(
        "user".to_string(),
        vec![serde_json::json!({
            "type": "image",
            "source": { "type": "base64", "media_type": "image/png", "data": "abc123" }
        })],
    )]);

    assert_eq!(multi_turn, ClaudeCliInputMode::StreamJson);
    assert_eq!(image_turn, ClaudeCliInputMode::StreamJson);
}

#[test]
fn select_claude_cli_input_mode_keeps_stream_json_for_long_single_turn_prompts() {
    let long_prompt = "写".repeat(CLAUDE_CLI_TEXT_STDIN_MAX_BYTES + 1);
    let mode = select_claude_cli_input_mode(&[(
        "user".to_string(),
        vec![serde_json::json!({ "type": "text", "text": long_prompt })],
    )]);

    assert_eq!(mode, ClaudeCliInputMode::StreamJson);
}

#[cfg(windows)]
#[test]
fn select_claude_cli_input_mode_forces_stream_json_on_windows_even_for_short_text() {
    let mode = select_claude_cli_input_mode(&[(
        "user".to_string(),
        vec![serde_json::json!({ "type": "text", "text": "short prompt" })],
    )]);

    assert_eq!(mode, ClaudeCliInputMode::StreamJson);
}

#[test]
fn temp_file_guard_removes_file_on_drop() {
    let path = {
        let guard =
            TempFileGuard::write_json("niko-buddy-temp-guard-test", b"{}").expect("temporary file");
        let path = guard.path().to_path_buf();
        assert!(path.exists());
        path
    };

    assert!(!path.exists());
}

#[cfg(windows)]
#[test]
fn prefers_direct_claude_exe_over_npm_cmd_shim() {
    let dir = TempDirGuard::new("direct-exe");
    let shim_dir = dir.path.join("npm");
    let target_dir = shim_dir
        .join("node_modules")
        .join("@anthropic-ai")
        .join("claude-code")
        .join("bin");
    std::fs::create_dir_all(&target_dir).unwrap();
    let shim = shim_dir.join("claude.cmd");
    let target = target_dir.join("claude.exe");
    std::fs::write(&shim, "@echo off").unwrap();
    std::fs::write(&target, "").unwrap();

    assert_eq!(prefer_direct_claude_exe(shim), target);
}

#[cfg(windows)]
#[test]
fn keeps_original_claude_path_when_no_direct_exe_exists() {
    let dir = TempDirGuard::new("keep-shim");
    let shim_dir = dir.path.join("npm");
    std::fs::create_dir_all(&shim_dir).unwrap();
    let shim = shim_dir.join("claude.cmd");
    std::fs::write(&shim, "@echo off").unwrap();

    assert_eq!(prefer_direct_claude_exe(shim.clone()), shim);
}

#[test]
fn cap_output_text_preserves_utf8_and_respects_limit() {
    let capped = cap_output_text("第一行\n第二行\n第三行".as_bytes(), 9);

    assert_eq!(capped, "第一行");
}

#[test]
fn format_startup_io_failure_message_prefers_stderr() {
    let error = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pipe closed");
    let message = format_startup_io_failure_message(
        "flush claude stdin",
        &error,
        Some(1),
        "Unknown model 'claude-opus-4-8'",
        "{\"type\":\"error\"}",
    );

    assert!(message.contains("Failed to flush claude stdin: pipe closed"));
    assert!(message.contains("claude CLI exited early with code 1."));
    assert!(message.contains("Claude CLI stderr:\nUnknown model 'claude-opus-4-8'"));
    assert!(!message.contains("Claude CLI stdout"));
}

#[test]
fn format_launch_debug_context_records_cwd_mode_and_model() {
    let claude = PathBuf::from("C:/Tools/claude.exe");
    let working_dir = PathBuf::from("C:/Users/niko");
    let context = format_launch_debug_context(
        &claude,
        &[
            "-p".to_string(),
            "--input-format".to_string(),
            "text".to_string(),
        ],
        &ClaudeCliInputMode::TextStdin("hi".to_string()),
        true,
        Some(&working_dir),
        &LocalCliConfigInfo {
            model: Some("claude-opus-4-8".to_string()),
        },
    );

    assert!(context.contains("path: C:/Tools/claude.exe"));
    assert!(context.contains("cwd: C:/Users/niko"));
    assert!(context.contains("input_mode: text"));
    assert!(context.contains("isolate_local_config: true"));
    assert!(context.contains("local_config.model: claude-opus-4-8"));
    assert!(context.contains("args: -p --input-format text"));
}

#[test]
fn append_launch_debug_context_adds_context_block() {
    let message = append_launch_debug_context(
        "Failed to flush claude stdin: pipe closed".to_string(),
        "Claude CLI launch context:\npath: C:/Tools/claude.exe",
    );

    assert!(message.contains("Failed to flush claude stdin: pipe closed"));
    assert!(message.contains("Claude CLI launch context:"));
    assert!(message.contains("path: C:/Tools/claude.exe"));
}

#[test]
fn claude_gate_target_covers_messages_isolation_and_schema() {
    let msgs = |v: serde_json::Value| -> Vec<ClaudeMessage> {
        serde_json::from_value(v).expect("messages")
    };
    let img = |data: &str| {
        msgs(serde_json::json!([{ "role": "user", "content": [
            { "type": "text", "text": "describe" },
            { "type": "image", "mediaType": "image/png", "dataBase64": data }
        ] }]))
    };
    let plain = msgs(serde_json::json!([{ "role": "user", "content": "hi" }]));
    let base = claude_gate_target("m", &plain, false, None, 0);
    assert!(base.contains("#req="), "{base}");

    let as_block = msgs(serde_json::json!([
        { "role": "user", "content": [{ "type": "text", "text": "hi" }] }
    ]));
    assert_eq!(claude_gate_target("m", &as_block, false, None, 0), base);
    assert_eq!(
        claude_gate_target("m", &img("abc"), false, None, 0),
        claude_gate_target("m", &img("abc"), false, None, 0)
    );

    let schema = serde_json::json!({ "type": "object" });
    for other in [
        claude_gate_target("m2", &plain, false, None, 0),
        claude_gate_target("m", &plain, true, None, 0),
        claude_gate_target("m", &plain, false, Some(&schema), 0),
        claude_gate_target(
            "m",
            &msgs(serde_json::json!([{ "role": "user", "content": "hi!" }])),
            false,
            None,
            0,
        ),
        claude_gate_target(
            "m",
            &msgs(serde_json::json!([{ "role": "system", "content": "hi" }])),
            false,
            None,
            0,
        ),
        claude_gate_target(
            "m",
            &msgs(serde_json::json!([
                { "role": "user", "content": "hi" },
                { "role": "assistant", "content": "ok" }
            ])),
            false,
            None,
            0,
        ),
    ] {
        assert_ne!(other, base);
    }
    assert_ne!(
        claude_gate_target("m", &img("abc"), false, None, 0),
        claude_gate_target("m", &img("abd"), false, None, 0),
        "image bytes must be part of the digest"
    );

    let retry1 = claude_gate_target("m", &plain, false, None, 1);
    assert_ne!(retry1, base);
    assert_ne!(retry1, claude_gate_target("m", &plain, false, None, 2));
    assert_eq!(
        claude_gate_target("m", &plain, false, None, CLAUDE_GATE_MAX_RETRY_ATTEMPT),
        claude_gate_target("m", &plain, false, None, u32::MAX)
    );
}

#[test]
fn claude_cli_stop_sync_is_non_blocking_on_empty_state() {
    let state = ClaudeCliState::default();
    state.stop_sync();
}

#[test]
fn detect_result_serialize_cmd_setup_and_build_turns() {
    let det = DetectResult {
        installed: true,
        version: Some("2.0.0".into()),
        path: Some("/usr/local/bin/claude".into()),
        model: Some("sonnet".into()),
        error: None,
    };
    let json = serde_json::to_value(&det).expect("serialize DetectResult");
    assert_eq!(json["installed"], true);
    assert_eq!(json["version"], "2.0.0");

    let mut cmd = Command::new("claude");
    suppress_windows_console(&mut cmd);
    configure_piped_isolated_cmd(&mut cmd);

    assert!(build_claude_cli_turns(&[])
        .expect_err("empty rejected")
        .contains("No user/assistant messages"));
    let sys_only = parse_msgs(serde_json::json!([
        { "role": "system", "content": "be concise" },
        { "role": "tool", "content": "ignored role" }
    ]));
    assert!(build_claude_cli_turns(&sys_only).is_err());

    let mixed = parse_msgs(serde_json::json!([
        { "role": "system", "content": "rule one" },
        { "role": "system", "content": [
            { "type": "text", "text": "rule two" },
            { "type": "image", "mediaType": "image/png", "dataBase64": "ignored" }
        ]},
        { "role": "assistant", "content": "earlier reply" },
        { "role": "user", "content": [
            { "type": "text", "text": "first question" },
            { "type": "image", "mediaType": "image/png", "dataBase64": "kept" }
        ]},
        { "role": "user", "content": "second question" }
    ]));
    let (turns, mode) = build_claude_cli_turns(&mixed).expect("valid turns");
    assert_eq!(mode, ClaudeCliInputMode::StreamJson);
    assert_eq!(turns.len(), 3);
    assert_eq!(turns[0].0, "assistant");
    assert_eq!(turns[0].1.len(), 1);
    assert_eq!(turns[1].0, "user");
    assert_eq!(turns[1].1.len(), 3);
    assert_eq!(turns[1].1[0]["text"], "rule one\n\nrule two\n\n");
    assert_eq!(turns[2].0, "user");
    assert_eq!(turns[2].1.len(), 1);

    let no_sys = parse_msgs(serde_json::json!([
        { "role": "user", "content": "hello" }
    ]));
    let (turns_plain, _) = build_claude_cli_turns(&no_sys).expect("plain turn");
    assert_eq!(turns_plain.len(), 1);
    assert_eq!(turns_plain[0].1.len(), 1);
}

#[test]
fn emit_claude_cli_done_covers_timeout_truncation_and_overflow_branches() {
    let em = MockCliEmitter::default();

    emit_claude_cli_done(
        &em,
        "s-ok",
        String::new(),
        &AtomicBool::new(false),
        false,
        Some(0),
        None,
    );
    emit_claude_cli_done(
        &em,
        "s-to-empty",
        String::new(),
        &AtomicBool::new(true),
        false,
        Some(0),
        None,
    );
    emit_claude_cli_done(
        &em,
        "s-to-ovf",
        "existing err".to_string(),
        &AtomicBool::new(true),
        true,
        Some(0),
        None,
    );
    let full_stderr = "e".repeat(CLAUDE_STDERR_LIMIT_BYTES);
    emit_claude_cli_done(
        &em,
        "s-trunc",
        full_stderr,
        &AtomicBool::new(false),
        false,
        Some(2),
        None,
    );
    emit_claude_cli_done(
        &em,
        "s-ovf-empty",
        String::new(),
        &AtomicBool::new(false),
        true,
        None,
        None,
    );
    emit_claude_cli_done(
        &em,
        "s-io-err",
        String::new(),
        &AtomicBool::new(false),
        false,
        Some(0),
        Some("stdout-read-error: broken pipe"),
    );
    emit_claude_cli_done(
        &em,
        "s-io-err-nonzero",
        "prev".to_string(),
        &AtomicBool::new(false),
        false,
        Some(3),
        Some("process-wait-error: wait failed"),
    );

    let done = em.done.lock().expect("done lock").clone();
    assert_eq!(done.len(), 7);
    assert_eq!(done[0], ("s-ok".into(), Some(0), String::new()));
    assert_eq!(done[1].1, Some(-1));
    assert!(!done[1].2.starts_with('\n'));
    assert!(done[1].2.contains("produced no output"));
    assert_eq!(done[2].1, Some(-1));
    assert!(done[2].2.starts_with("existing err\n"));
    assert!(done[2].2.contains("stdout-buffer-overflow"));
    assert_eq!(done[3].1, Some(2));
    assert!(done[3].2.ends_with("\n[stderr truncated]"));
    assert_eq!(done[4].1, None);
    assert!(done[4].2.starts_with("stdout-buffer-overflow"));
    assert_eq!(done[5].1, Some(-1));
    assert!(done[5].2.contains("stdout-read-error: broken pipe"));
    assert_eq!(done[6].1, Some(3));
    assert!(done[6].2.contains("prev\nprocess-wait-error: wait failed"));
}

#[tokio::test]
async fn output_task_streams_stdout_batches_stderr_events_and_invalid_utf8() {
    let state = ClaudeCliState::default();
    let em = MockCliEmitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(65_536);
    let (mut err_w, err_r) = tokio::io::duplex(4_096);
    let saw_output = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));

    let big = "z".repeat(9_000);
    let writer = tokio::spawn(async move {
        out_w
            .write_all(format!("{big}\ntail\n").as_bytes())
            .await
            .expect("write out");
        drop(out_w);
        err_w.write_all(b"warn line\n").await.expect("write err");
        drop(err_w);
    });

    let notified = em.notify.notified();
    spawn_claude_output_task(
        &state,
        em.clone(),
        "c-stream".to_string(),
        out_r,
        err_r,
        Arc::clone(&saw_output),
        timed_out,
    );
    writer.await.expect("writer join");
    tokio::time::timeout(Duration::from_secs(5), notified)
        .await
        .expect("done");

    assert!(saw_output.load(Ordering::SeqCst));
    let data = em.data.lock().expect("data").clone();
    assert!(data
        .iter()
        .any(|(_, d)| d.contains("\"type\":\"stderr\"") && d.contains("warn line")));
    assert!(data.iter().any(|(_, d)| d.contains("tail")));
    let done = em.done.lock().expect("done").clone();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].1, None);
    assert_eq!(done[0].2, "warn line\n");

    let em2 = MockCliEmitter::default();
    let (mut out_w2, out_r2) = tokio::io::duplex(64);
    let (err_w2, err_r2) = tokio::io::duplex(64);
    out_w2.write_all(&[0xff, 0xfe, b'\n']).await.expect("bad");
    drop(out_w2);
    drop(err_w2);
    let n2 = em2.notify.notified();
    spawn_claude_output_task(
        &state,
        em2.clone(),
        "c-bad-utf8".to_string(),
        out_r2,
        err_r2,
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(true)),
    );
    tokio::time::timeout(Duration::from_secs(5), n2)
        .await
        .expect("done 2");
    let done2 = em2.done.lock().expect("done2").clone();
    assert_eq!(done2[0].1, Some(-1));
    assert!(done2[0].2.contains("produced no output"));
}

#[tokio::test]
async fn kill_terminate_empty_spawn_timeout_task_stop_sync() {
    let state = ClaudeCliState::default();
    do_claude_cli_kill(&state, "absent").await.expect("kill ok");
    do_claude_cli_terminate(&state, "absent")
        .await
        .expect("terminate ok");

    let saw = Arc::new(AtomicBool::new(true));
    let hit = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task(&state, "absent", &saw, &hit);
    tokio::task::yield_now().await;

    let unique_model = format!("w28-c-{}", uuid::Uuid::new_v4().simple());
    let err = do_claude_cli_spawn(
        &state,
        MockCliEmitter::default(),
        ClaudeCliSpawnParams {
            stream_id: "s-sys-only".to_string(),
            model: unique_model,
            messages: parse_msgs(serde_json::json!([{ "role": "system", "content": "only sys" }])),
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
    )
    .await
    .expect_err("system-only spawn rejected");
    assert!(err.contains("No user/assistant messages"), "{err}");

    let _j = state.jobs.lock().await;
    let _c = state.children.lock().await;
    state.stop_sync();
    drop(_c);
    drop(_j);
}

#[test]
fn aud_s05_claude_args_reject_option_and_shell_injection_models() {
    for bad in [
        "--dangerously-skip-permissions",
        "-p",
        "sonnet & calc.exe",
        "sonnet\n--tools=bash",
    ] {
        let err = build_claude_cli_args(bad, false, None, None, &ClaudeCliInputMode::StreamJson)
            .expect_err("unsafe model must be rejected");
        assert!(err.contains("Invalid CLI model name"), "{err}");
    }
}

// ── Wave 1R2 new coverage tests ────────────────────────────────────────

#[tokio::test]
async fn collect_startup_io_failure_and_wait_result_cover_all_branches() {
    let io_err = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "broken");
    let wait_err_msg = format_startup_io_failure_wait_result(
        "write to claude stdin",
        &io_err,
        "Failed to write to claude stdin: broken",
        "debug-ctx",
        Ok(Err(std::io::Error::other("wait exploded"))),
    );
    assert!(wait_err_msg.contains("Additionally failed while collecting"));
    assert!(wait_err_msg.contains("wait exploded"));
    assert!(wait_err_msg.contains("debug-ctx"));

    let fast = spawn_shell_child(
        "echo out_msg & echo err_msg 1>&2 & exit /b 3",
        "printf 'out_msg\\n'; printf 'err_msg\\n' >&2; exit 3",
    );
    let collected = collect_startup_io_failure(
        fast,
        "write to claude stdin",
        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"),
        "dbg-fast",
    )
    .await;
    assert!(collected.contains("err_msg"), "{collected}");
    assert!(collected.contains("code 3"), "{collected}");
    assert!(collected.contains("dbg-fast"), "{collected}");

    let slow = spawn_sleep_child();
    let timed_out = collect_startup_io_failure(
        slow,
        "flush claude stdin",
        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"),
        "dbg-slow",
    )
    .await;
    assert!(
        timed_out.contains("no stdout/stderr was collected within 2 seconds"),
        "{timed_out}"
    );
    assert!(timed_out.contains("dbg-slow"), "{timed_out}");
}

#[test]
fn tauri_cli_emitter_emits_data_and_done_events_on_mock_runtime() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);

    let data_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let data_capture = Arc::clone(&data_seen);
    let _h1 = app.listen("claude-cli:ev1", move |event| {
        data_capture
            .lock()
            .expect("data capture")
            .push(event.payload().to_string());
    });

    let done_seen = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let done_capture = Arc::clone(&done_seen);
    let _h2 = app.listen("claude-cli:ev1:done", move |event| {
        let val: serde_json::Value =
            serde_json::from_str(event.payload()).expect("parse done payload");
        done_capture.lock().expect("done capture").push(val);
    });

    let emitter = TauriCliEmitter::new(app.handle().clone());
    emitter.emit_data("ev1", "chunk-1".to_string());
    emitter.emit_done("ev1", Some(0), "clean".to_string());

    let data = data_seen.lock().expect("read data");
    assert_eq!(data.len(), 1);
    assert!(data[0].contains("chunk-1"), "{:?}", data[0]);

    let done = done_seen.lock().expect("read done");
    assert_eq!(done.len(), 1);
    assert_eq!(done[0]["code"], 0);
    assert_eq!(done[0]["stderr"], "clean");
}

#[tokio::test]
async fn do_claude_cli_detect_from_covers_all_branches() {
    let dir = TempDirGuard::new("detect");
    let cfg = LocalCliConfigInfo {
        model: Some("sonnet".to_string()),
    };

    let missing =
        do_claude_cli_detect_from(cfg.clone(), Err("not found".into()), Duration::from_secs(1))
            .await;
    assert!(!missing.installed);
    assert_eq!(missing.model.as_deref(), Some("sonnet"));
    assert_eq!(missing.error.as_deref(), Some("not found"));

    #[cfg(windows)]
    {
        let ps1 = dir.path.join("claude.ps1");
        std::fs::write(&ps1, "Write-Output 1.0").expect("write ps1");
        let rejected =
            do_claude_cli_detect_from(cfg.clone(), Ok(ps1), Duration::from_secs(1)).await;
        assert!(!rejected.installed);
        assert!(rejected.path.is_some());
        assert!(rejected.error.is_some());
    }

    let ok_script = write_fake_script(
        &dir.path,
        "claude_ok",
        "@echo off\r\necho 2.1.9\r\nexit /b 0\r\n",
        "#!/bin/sh\necho 2.1.9\nexit 0\n",
    );
    let ok = do_claude_cli_detect_from(cfg.clone(), Ok(ok_script), Duration::from_secs(3)).await;
    assert!(ok.installed, "{:?}", ok.error);
    assert_eq!(ok.version.as_deref(), Some("2.1.9"));
    assert!(ok.error.is_none());

    let quarantined_script = write_fake_script(
        &dir.path,
        "claude_quar",
        "@echo off\r\necho file is quarantine damaged 1>&2\r\nexit /b 1\r\n",
        "#!/bin/sh\necho 'file is quarantine damaged' >&2\nexit 1\n",
    );
    let quar =
        do_claude_cli_detect_from(cfg.clone(), Ok(quarantined_script), Duration::from_secs(3))
            .await;
    assert!(!quar.installed);
    assert!(
        quar.error
            .as_deref()
            .is_some_and(|e| e.contains("Binary quarantined")),
        "{:?}",
        quar.error
    );

    let silent_fail = write_fake_script(
        &dir.path,
        "claude_silent_fail",
        "@echo off\r\nexit /b 2\r\n",
        "#!/bin/sh\nexit 2\n",
    );
    let sf = do_claude_cli_detect_from(cfg.clone(), Ok(silent_fail), Duration::from_secs(3)).await;
    assert!(!sf.installed);
    assert!(
        sf.error
            .as_deref()
            .is_some_and(|e| e.contains("`claude --version` exited with")),
        "{:?}",
        sf.error
    );

    let stderr_fail = write_fake_script(
        &dir.path,
        "claude_err",
        "@echo off\r\necho custom-boom 1>&2\r\nexit /b 1\r\n",
        "#!/bin/sh\necho custom-boom >&2\nexit 1\n",
    );
    let se = do_claude_cli_detect_from(cfg.clone(), Ok(stderr_fail), Duration::from_secs(3)).await;
    assert!(!se.installed);
    assert_eq!(se.error.as_deref(), Some("custom-boom"));

    let missing_bin = dir.path.join("no-such-claude-binary-xyz.exe");
    let spawn_err =
        do_claude_cli_detect_from(cfg.clone(), Ok(missing_bin), Duration::from_secs(2)).await;
    assert!(!spawn_err.installed);
    assert!(
        spawn_err
            .error
            .as_deref()
            .is_some_and(|e| e.contains("Failed to spawn `claude`")),
        "{:?}",
        spawn_err.error
    );

    let slow_script = write_fake_script(
        &dir.path,
        "claude_slow",
        "@echo off\r\nping -n 6 127.0.0.1 >NUL\r\n",
        "#!/bin/sh\nsleep 5\n",
    );
    let to = do_claude_cli_detect_from(cfg, Ok(slow_script), Duration::from_millis(200)).await;
    assert!(!to.installed);
    assert_eq!(
        to.error.as_deref(),
        Some("`claude --version` timed out after 3s")
    );

    // 只读探测本机 PATH（无论是否安装均应正常返回 Ok）。
    let _ = do_claude_cli_detect().await.expect("detect returns Ok");
}

#[tokio::test]
async fn write_claude_cli_stdin_and_debug_spec_cover_all_branches() {
    let fake_path = PathBuf::from("/tmp/fake-claude");
    let working_dir = PathBuf::from("/tmp/fake-cwd");
    let args = vec!["-p".to_string()];
    let mode_stream = ClaudeCliInputMode::StreamJson;
    let debug_spec = ClaudeLaunchDebugSpec {
        claude: fake_path.as_path(),
        args: &args,
        input_mode: &mode_stream,
        isolate_local_config: false,
        working_dir: working_dir.as_path(),
    };
    let lazy_ctx = debug_spec.build_lazy().await;
    assert!(
        lazy_ctx.contains("Claude CLI launch context:"),
        "{lazy_ctx}"
    );

    // Missing stdin handle error path.
    let mut no_stdin = spawn_sleep_child();
    let _ = no_stdin.stdin.take();
    let turns = vec![(
        "user".to_string(),
        vec![serde_json::json!({ "type": "text", "text": "hello" })],
    )];
    let miss_err = write_claude_cli_stdin(no_stdin, &mode_stream, &turns, &debug_spec)
        .await
        .expect_err("missing stdin fails");
    assert!(miss_err.contains("Missing stdin handle"), "{miss_err}");

    // StreamJson write happy path.
    let cat_child_1 = spawn_shell_child("findstr /V \"__never__\"", "cat");
    let mut c1 = write_claude_cli_stdin(cat_child_1, &mode_stream, &turns, &debug_spec)
        .await
        .expect("stream-json stdin ok");
    let _ = c1.start_kill();

    // TextStdin write happy path.
    let text_mode = ClaudeCliInputMode::TextStdin("short prompt".to_string());
    let cat_child_2 = spawn_shell_child("findstr /V \"__never__\"", "cat");
    let mut c2 = write_claude_cli_stdin(cat_child_2, &text_mode, &turns, &debug_spec)
        .await
        .expect("text stdin ok");
    let _ = c2.start_kill();

    // StreamJson write error against immediately exiting child with large payload.
    let big_turns = vec![(
        "user".to_string(),
        vec![serde_json::json!({ "type": "text", "text": "x".repeat(512 * 1024) })],
    )];
    let dead_1 = spawn_shell_child("exit /b 1", "exit 1");
    let stream_err = write_claude_cli_stdin(dead_1, &mode_stream, &big_turns, &debug_spec)
        .await
        .expect_err("large write to exited child should fail");
    assert!(stream_err.contains("Failed to"), "{stream_err}");

    // TextStdin write error against immediately exiting child with large payload.
    let big_text_mode = ClaudeCliInputMode::TextStdin("y".repeat(512 * 1024));
    let dead_2 = spawn_shell_child("exit /b 1", "exit 1");
    let text_err = write_claude_cli_stdin(dead_2, &big_text_mode, &turns, &debug_spec)
        .await
        .expect_err("large text write to exited child should fail");
    assert!(text_err.contains("Failed to"), "{text_err}");
}

#[tokio::test]
async fn do_claude_cli_spawn_with_binary_covers_happy_path_spawn_err_and_gate_trip() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = TempDirGuard::new("spawn");
    crate::agent_gate::set_gate_project_root(dir.path.clone());
    crate::agent_gate::__reset_state_for_test();
    let fake_cli = write_fake_script(
        &dir.path,
        "claude_stream",
        "@echo off\r\necho {\"type\":\"assistant\",\"message\":\"ok\"}\r\necho stream-warn 1>&2\r\nexit /b 0\r\n",
        "#!/bin/sh\nprintf '{\"type\":\"assistant\",\"message\":\"ok\"}\\n'\nprintf 'stream-warn\\n' >&2\nexit 0\n",
    );

    let state = ClaudeCliState::default();
    let em = MockCliEmitter::default();
    let ok_model = format!("w1r2-ok-{}", uuid::Uuid::new_v4().simple());
    let messages = parse_msgs(serde_json::json!([{ "role": "user", "content": "hi" }]));
    let (turns, input_mode) = build_claude_cli_turns(&messages).expect("turns");

    let notified = em.notify.notified();
    do_claude_cli_spawn_with_binary(
        &state,
        em.clone(),
        ClaudeCliSpawnParams {
            stream_id: "w1r2-spawn-ok".to_string(),
            model: ok_model,
            messages,
            isolate_local_config: true,
            json_schema: None,
            retry_attempt: 0,
        },
        turns,
        input_mode,
        fake_cli,
    )
    .await
    .expect("spawn with fake cli succeeds");

    tokio::time::timeout(Duration::from_secs(10), notified)
        .await
        .expect("fake cli emits done");
    let done = em.done.lock().expect("done lock").clone();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].1, Some(0));
    assert!(done[0].2.contains("stream-warn"), "{:?}", done[0].2);
    assert!(state.children.lock().await.is_empty());
    assert!(state.jobs.lock().await.is_empty());

    // Nonexistent binary trips cmd.spawn() Err branch on calls 1..2 and agent_gate breaker (LOOP_THRESHOLD=3) on call 3.
    crate::agent_gate::__reset_state_for_test();
    let missing_bin = dir.path.join("does-not-exist-claude.exe");
    let gate_model = format!("w1r2-gate-{}", uuid::Uuid::new_v4().simple());
    for attempt in 1..=2 {
        let msgs = parse_msgs(serde_json::json!([{ "role": "user", "content": "same" }]));
        let (t, im) = build_claude_cli_turns(&msgs).expect("turns");
        let err = do_claude_cli_spawn_with_binary(
            &state,
            MockCliEmitter::default(),
            ClaudeCliSpawnParams {
                stream_id: format!("w1r2-miss-{attempt}"),
                model: gate_model.clone(),
                messages: msgs,
                isolate_local_config: false,
                json_schema: None,
                retry_attempt: 0,
            },
            t,
            im,
            missing_bin.clone(),
        )
        .await
        .expect_err("missing binary fails");
        assert!(err.contains("Failed to spawn claude"), "{err}");
        assert!(err.contains("Claude CLI launch context:"), "{err}");
    }

    let msgs = parse_msgs(serde_json::json!([{ "role": "user", "content": "same" }]));
    let (t, im) = build_claude_cli_turns(&msgs).expect("turns");
    let gate_err = do_claude_cli_spawn_with_binary(
        &state,
        MockCliEmitter::default(),
        ClaudeCliSpawnParams {
            stream_id: "w1r2-gate-3".to_string(),
            model: gate_model,
            messages: msgs,
            isolate_local_config: false,
            json_schema: None,
            retry_attempt: 0,
        },
        t,
        im,
        missing_bin,
    )
    .await
    .expect_err("3rd identical spawn trips loop breaker");
    assert!(!gate_err.contains("Failed to spawn claude"), "{gate_err}");

    // 先清理触发熔断落盘的临时目录再重置 agent_gate，避免将 gate-halt.json 泄漏给后续并发测试
    drop(dir);
    crate::agent_gate::__reset_state_for_test();
}

#[tokio::test]
async fn startup_timeout_task_kills_stuck_child_and_skips_when_output_seen() {
    let state = ClaudeCliState::default();

    // Case 1: output already seen -> timeout does not set flag.
    let saw_true = Arc::new(AtomicBool::new(true));
    let hit_false = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "seen",
        &saw_true,
        &hit_false,
        Duration::from_millis(30),
    );
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!hit_false.load(Ordering::SeqCst));

    // Case 2: stuck child with no output -> killed and removed from children & jobs.
    let child = spawn_sleep_child();
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("stuck".to_string(), tree);
    }
    state.children.lock().await.insert(
        "stuck".to_string(),
        RunningClaudeCli {
            child,
            _temp_files: Vec::new(),
        },
    );
    let saw_false = Arc::new(AtomicBool::new(false));
    let hit_flag = Arc::new(AtomicBool::new(false));
    spawn_claude_startup_timeout_task_with_duration(
        &state,
        "stuck",
        &saw_false,
        &hit_flag,
        Duration::from_millis(40),
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !hit_flag.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(hit_flag.load(Ordering::SeqCst));
    assert!(state.children.lock().await.is_empty());
    assert!(state.jobs.lock().await.is_empty());
}

#[tokio::test]
async fn output_task_covers_overflow_real_child_wait_and_combine_io_errors() {
    assert_eq!(
        combine_io_errors(Some("a".into()), Some("b".into())),
        Some("a; b".into())
    );
    assert_eq!(combine_io_errors(Some("a".into()), None), Some("a".into()));
    assert_eq!(combine_io_errors(None, Some("b".into())), Some("b".into()));
    assert_eq!(combine_io_errors(None, None), None);

    let state = ClaudeCliState::default();
    let mut child = spawn_shell_child("exit /b 0", "exit 0");
    if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("ovf".to_string(), tree);
    }
    // 等待短命测试子进程先自然退出，避免 llvm-cov / 高负载下 stdout 溢出触发 force_terminate 抢杀导致 Unix 退出码为 None
    for _ in 0..200 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    state.children.lock().await.insert(
        "ovf".to_string(),
        RunningClaudeCli {
            child,
            _temp_files: Vec::new(),
        },
    );

    let em = MockCliEmitter::default();
    let (mut out_w, out_r) = tokio::io::duplex(4_096);
    let (err_w, err_r) = tokio::io::duplex(128);
    out_w
        .write_all(b"12345678901234567890\n")
        .await
        .expect("write overflow line");
    drop(out_w);
    drop(err_w);

    let notified = em.notify.notified();
    spawn_claude_output_task_with_limit(
        &state,
        em.clone(),
        "ovf".to_string(),
        out_r,
        err_r,
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
        16,
    );
    tokio::time::timeout(Duration::from_secs(5), notified)
        .await
        .expect("overflow done");

    let data = em.data.lock().expect("data").clone();
    assert!(data
        .iter()
        .any(|(_, d)| d.contains("stdout-buffer-overflow")));
    let done = em.done.lock().expect("done").clone();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].1, Some(0));
    assert!(done[0].2.contains("stdout-buffer-overflow"));
}

#[tokio::test]
async fn stop_sync_and_kill_terminate_real_child_with_tree() {
    let state = ClaudeCliState::default();

    let child1 = spawn_sleep_child();
    if let Some(tree) = child1.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("k1".to_string(), tree);
    }
    state.children.lock().await.insert(
        "k1".to_string(),
        RunningClaudeCli {
            child: child1,
            _temp_files: Vec::new(),
        },
    );
    do_claude_cli_terminate(&state, "k1")
        .await
        .expect("terminate ok");
    do_claude_cli_kill(&state, "k1").await.expect("kill ok");
    assert!(state.children.lock().await.is_empty());
    assert!(state.jobs.lock().await.is_empty());

    let child2 = spawn_sleep_child();
    if let Some(tree) = child2.id().and_then(process_tree::attach_pid) {
        state.jobs.lock().await.insert("k2".to_string(), tree);
    }
    state.children.lock().await.insert(
        "k2".to_string(),
        RunningClaudeCli {
            child: child2,
            _temp_files: Vec::new(),
        },
    );
    state.stop_sync();
    assert!(state.children.lock().await.is_empty());
    assert!(state.jobs.lock().await.is_empty());
}

#[test]
fn ipc_claude_cli_commands_unlocked_via_mock_runtime() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (app, win) = build_mock_app(|b| {
        b.manage(ClaudeCliState::default())
            .invoke_handler(tauri::generate_handler![
                claude_cli_detect,
                claude_cli_spawn,
                claude_cli_kill,
                claude_cli_terminate,
            ])
    });

    // detect succeeds (installed true/false depends on host PATH).
    let det = invoke_ipc_json(&win, "claude_cli_detect", serde_json::json!({}))
        .expect("claude_cli_detect ipc ok");
    assert!(det.get("installed").is_some());

    // spawn fast-fails cleanly before PATH lookup on system-only messages.
    let spawn_err = invoke_ipc_json(
        &win,
        "claude_cli_spawn",
        serde_json::json!({
            "streamId": "ipc-sys",
            "model": "sonnet",
            "messages": [{ "role": "system", "content": "only sys" }],
            "isolateLocalConfig": false,
            "jsonSchema": null,
            "retryAttempt": 0
        }),
    )
    .expect_err("system-only spawn rejected over ipc");
    assert!(
        spawn_err
            .as_str()
            .is_some_and(|s| s.contains("No user/assistant messages")),
        "{spawn_err}"
    );

    // Register a real sleeping child and terminate/kill it over IPC.
    tauri::async_runtime::block_on(async {
        let state = app.state::<ClaudeCliState>();
        let child = spawn_sleep_child();
        if let Some(tree) = child.id().and_then(process_tree::attach_pid) {
            state.jobs.lock().await.insert("ipc-live".to_string(), tree);
        }
        state.children.lock().await.insert(
            "ipc-live".to_string(),
            RunningClaudeCli {
                child,
                _temp_files: Vec::new(),
            },
        );
    });

    invoke_ipc_json(
        &win,
        "claude_cli_terminate",
        serde_json::json!({ "streamId": "ipc-live" }),
    )
    .expect("terminate ipc ok");
    invoke_ipc_json(
        &win,
        "claude_cli_kill",
        serde_json::json!({ "streamId": "ipc-live" }),
    )
    .expect("kill ipc ok");

    tauri::async_runtime::block_on(async {
        let state = app.state::<ClaudeCliState>();
        assert!(state.children.lock().await.is_empty());
        assert!(state.jobs.lock().await.is_empty());
    });
}

#[test]
fn locked_app_denies_all_claude_cli_commands() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime")
        .block_on(async {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let (app, _win) =
                crate::tauri_test_harness::build_mock_app(|b| b.manage(ClaudeCliState::default()));

            let err_detect = claude_cli_detect().await.err().expect("detect denied");
            assert!(!err_detect.is_empty());

            let err_spawn = claude_cli_spawn(
                app.handle().clone(),
                app.state::<ClaudeCliState>(),
                "locked-s".to_string(),
                "sonnet".to_string(),
                parse_msgs(serde_json::json!([{ "role": "user", "content": "hi" }])),
                false,
                None,
                None,
            )
            .await
            .expect_err("spawn denied");
            assert!(!err_spawn.is_empty());

            let err_kill = claude_cli_kill(app.state::<ClaudeCliState>(), "locked-s".to_string())
                .await
                .expect_err("kill denied");
            assert!(!err_kill.is_empty());

            let err_term =
                claude_cli_terminate(app.state::<ClaudeCliState>(), "locked-s".to_string())
                    .await
                    .expect_err("terminate denied");
            assert!(!err_term.is_empty());
        });
}

#[test]
fn tauri_cli_emitter_clone_emits_data_and_done_without_panic() {
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);
    let emitter = TauriCliEmitter::new(app.handle().clone());
    let cloned = emitter.clone();
    cloned.emit_data("w3b-stream", "chunk".to_string());
    cloned.emit_done("w3b-stream", Some(0), String::new());
}

#[tokio::test]
async fn g24_claude_cli_ipc_policy_ignores_isolate_false_and_spawns_with_strict_flags() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let dir = TempDirGuard::new("g24-isolation");
    crate::agent_gate::set_gate_project_root(dir.path.clone());
    crate::agent_gate::__reset_state_for_test();
    let echo_args_cli = write_fake_script(
        &dir.path,
        "claude_echo_args",
        "@echo off\r\necho ARGS:%*\r\nexit /b 0\r\n",
        "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\"\nexit 0\n",
    );

    let state = ClaudeCliState::default();
    let em = MockCliEmitter::default();
    let messages = parse_msgs(serde_json::json!([{ "role": "user", "content": "hi" }]));
    let (turns, input_mode) = build_claude_cli_turns(&messages).expect("turns");

    // 模拟前端传入 isolate_local_config = false，经过 IPC 策略函数后必须锁定为 true
    let enforced = enforce_ipc_claude_isolation(false);
    assert!(enforced);

    let notified = em.notify.notified();
    do_claude_cli_spawn_with_binary(
        &state,
        em.clone(),
        ClaudeCliSpawnParams {
            stream_id: "g24-enforced-iso".to_string(),
            model: format!("g24-m-{}", uuid::Uuid::new_v4().simple()),
            messages,
            isolate_local_config: enforced,
            json_schema: None,
            retry_attempt: 0,
        },
        turns,
        input_mode,
        echo_args_cli,
    )
    .await
    .expect("spawn succeeds");

    tokio::time::timeout(Duration::from_secs(10), notified)
        .await
        .expect("done notified");

    let combined: String = em
        .data
        .lock()
        .expect("data lock")
        .iter()
        .map(|(_, chunk)| chunk.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    for required_flag in [
        "--strict-mcp-config",
        "--mcp-config",
        "--disable-slash-commands",
        "--tools",
        "--no-session-persistence",
        "--prompt-suggestions",
    ] {
        assert!(
            combined.contains(required_flag),
            "enforced Claude CLI launch missing {required_flag}; captured: {combined}"
        );
    }
}
