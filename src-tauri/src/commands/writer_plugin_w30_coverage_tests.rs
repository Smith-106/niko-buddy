use super::*;

struct TempDirGuard {
    path: PathBuf,
    junctions: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w30-wplugin-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            junctions: Vec::new(),
        }
    }

    #[cfg(any(windows, unix))]
    fn register_junction(&mut self, link: PathBuf) {
        self.junctions.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.junctions.drain(..).rev() {
            #[cfg(windows)]
            let _ = fs::remove_dir(&link);
            #[cfg(not(windows))]
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn dto_roundtrips_marker_and_plugins_json_helpers() {
    let status = WriterPluginStatus {
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        declarative_only: true,
        skill_count: SKILL_COUNT,
        agent_count: AGENT_COUNT,
        isolated_plugin_path: "/home/.niko-buddy/agy-plugin/niko-buddy-writer".to_string(),
        isolated_plugin_up_to_date: true,
        project_path: Some("/proj".to_string()),
        project_state: "synced".to_string(),
        project_version: Some(WRITER_PLUGIN_VERSION.to_string()),
        project_has_claude_md: true,
        global_installed: false,
        global_enabled: false,
        global_up_to_date: false,
        global_path: None,
        parent_code_repo_warning: None,
    };
    let status_rt: WriterPluginStatus =
        serde_json::from_str(&serde_json::to_string(&status).unwrap()).unwrap();
    assert_eq!(status_rt, status.clone());
    assert!(format!("{status:?}").contains("declarative_only"));

    let sync_res = WriterPluginSyncResult {
        ok: true,
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        project_path: "/proj".to_string(),
        include_claude_md: true,
        written_files: vec!["AGENTS.md".to_string()],
        unchanged_files: vec![],
        agents_md_preserved_user_content: false,
        parent_code_repo_warning: None,
        status,
    };
    let sync_rt: WriterPluginSyncResult =
        serde_json::from_str(&serde_json::to_string(&sync_res).unwrap()).unwrap();
    assert_eq!(sync_rt, sync_res.clone());
    assert!(format!("{sync_res:?}").contains("include_claude_md"));

    let global_res = WriterPluginGlobalResult {
        ok: true,
        plugin_name: WRITER_PLUGIN_NAME.to_string(),
        plugin_version: WRITER_PLUGIN_VERSION.to_string(),
        install_path: "/home/.gemini/config/plugins/niko-buddy-writer".to_string(),
        enabled: false,
        disabled: true,
        written_files: vec![],
        unchanged_files: vec![],
        enable_command: ENABLE_GLOBAL_COMMAND.to_string(),
        disable_command: DISABLE_GLOBAL_COMMAND.to_string(),
    };
    let global_rt: WriterPluginGlobalResult =
        serde_json::from_str(&serde_json::to_string(&global_res).unwrap()).unwrap();
    assert_eq!(global_rt, global_res.clone());
    assert!(format!("{global_res:?}").contains("disable_command"));

    // merge_project_plugins_json & project_plugins_json_has_entry
    let fresh = merge_project_plugins_json(None).unwrap();
    assert!(project_plugins_json_has_entry(&fresh));
    assert_eq!(merge_project_plugins_json(Some(&fresh)).unwrap(), fresh);
    let from_empty_obj = merge_project_plugins_json(Some("{}")).unwrap();
    assert!(project_plugins_json_has_entry(&from_empty_obj));
    assert!(merge_project_plugins_json(Some("[]"))
        .unwrap_err()
        .contains("must be a JSON object"));
    assert!(!project_plugins_json_has_entry("{bad"));
    assert!(!project_plugins_json_has_entry("[]"));
    assert!(!project_plugins_json_has_entry("{}"));
    assert!(!project_plugins_json_has_entry(r#"{"entries":1}"#));
    assert!(!project_plugins_json_has_entry(
        r#"{"entries":[{"path":"other"}]}"#
    ));

    // inspect_marker_block 无版本行 / 空版本号 + Debug/Clone/Eq
    let no_ver_raw = format!("{MARKER_START}\nbody\n{MARKER_END}");
    let inspected_no_ver = inspect_marker_block(&no_ver_raw, "AGENTS.md");
    assert_eq!(inspected_no_ver.clone(), inspected_no_ver);
    assert!(format!("{inspected_no_ver:?}").contains("Valid"));
    match inspected_no_ver {
        MarkerInspect::Valid { version, .. } => assert!(version.is_none()),
        other => panic!("expected Valid, got {other:?}"),
    }
    let empty_ver_raw =
        format!("{MARKER_START}\n{MARKER_VERSION_PREFIX}   {MARKER_VERSION_SUFFIX}\n{MARKER_END}");
    match inspect_marker_block(&empty_ver_raw, "AGENTS.md") {
        MarkerInspect::Valid { version, .. } => assert!(version.is_none()),
        other => panic!("expected Valid, got {other:?}"),
    }

    // merge_marker_block 空白 / 无尾换行追加 / 块无尾换行补 \n / 前后保留
    let (ws_out, ws_pres) =
        merge_marker_block(Some("   \n\t "), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
    assert!(!ws_pres);
    assert!(ws_out.ends_with('\n'));

    let (append_out, append_pres) =
        merge_marker_block(Some("user note"), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
    assert!(append_pres);
    assert!(append_out.starts_with("user note\n\n"));

    let (no_nl_out, no_nl_pres) =
        merge_marker_block(Some(&no_ver_raw), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
    assert!(!no_nl_pres);
    assert!(no_nl_out.ends_with('\n'));

    let wrapped = format!("before\n{no_ver_raw}\nafter\n");
    let (wrap_out, wrap_pres) =
        merge_marker_block(Some(&wrapped), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").unwrap();
    assert!(wrap_pres);
    assert!(wrap_out.starts_with("before\n") && wrap_out.ends_with("\nafter\n"));
}

#[test]
fn fs_guards_bundle_status_and_sync_error_branches() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("fs-status");
    let home = tmp.path.join("home");
    let proj = tmp.path.join("proj");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&proj).unwrap();

    // validate_existing_dir_root: 普通文件报错
    let reg = tmp.path.join("regular.txt");
    fs::write(&reg, b"x").unwrap();
    assert!(validate_existing_dir_root(&reg.to_string_lossy(), "root")
        .unwrap_err()
        .contains("must be an existing directory"));

    // probe_dir_writable: 不存在目录报错
    assert!(probe_dir_writable(&tmp.path.join("absent-dir"), "dir")
        .unwrap_err()
        .contains("is not writable"));

    // read_regular_file_if_present: 目录报错
    let sub_dir = proj.join("as-dir");
    fs::create_dir_all(&sub_dir).unwrap();
    assert!(read_regular_file_if_present(&proj, &sub_dir)
        .unwrap_err()
        .contains("Expected regular file"));

    // write_managed_file: 父路径被普通文件阻挡
    let parent_file = proj.join("parent-file");
    fs::write(&parent_file, b"f").unwrap();
    let mut w = Vec::new();
    let mut u = Vec::new();
    assert!(
        write_managed_file(&proj, &parent_file.join("child.md"), b"x", &mut w, &mut u)
            .unwrap_err()
            .contains("Failed to create directory")
    );

    // write_plugin_bundle: plugin_dir 被普通文件阻挡
    let blocked_plugin = home.join("blocked-plugin");
    fs::write(&blocked_plugin, b"f").unwrap();
    assert!(
        write_plugin_bundle(&home, &blocked_plugin, None, &mut w, &mut u)
            .unwrap_err()
            .contains("Failed to create plugin directory")
    );

    // write_plugin_bundle: 保留 agents/ 下非 legacy 自定义文件
    let iso = isolated_plugin_dir(&home);
    let custom_agent = iso.join("agents").join("my-custom.md");
    fs::create_dir_all(custom_agent.parent().unwrap()).unwrap();
    fs::write(&custom_agent, b"keep me").unwrap();
    write_plugin_bundle(&home, &iso, None, &mut w, &mut u).unwrap();
    assert!(custom_agent.is_file());
    assert!(is_plugin_bundle_up_to_date(&home, &iso, None));

    // 篡改包内文件后 is_plugin_bundle_up_to_date -> false
    fs::write(iso.join("plugin.json"), b"{}").unwrap();
    assert!(!is_plugin_bundle_up_to_date(&home, &iso, None));

    // Windows junction / Unix symlink 祖先 -> is_plugin_bundle_up_to_date -> false
    #[cfg(any(windows, unix))]
    {
        let ext = tmp.path.join("ext-home");
        fs::create_dir_all(&ext).unwrap();
        let link = home.join("linked-anc");
        #[cfg(windows)]
        let linked = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &ext.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&ext, &link).is_ok();
        if linked {
            tmp.register_junction(link.clone());
            assert!(!is_plugin_bundle_up_to_date(&home, &link.join("sub"), None));
        }
    }

    // status_in: 空白 project_path + 全局 plugin.json 非法 JSON & 无 disabled 字段
    let gdir = global_plugin_dir(&home);
    fs::create_dir_all(&gdir).unwrap();
    fs::write(gdir.join("plugin.json"), b"{broken").unwrap();
    let st_bad_g = status_in(&home, Some("   ")).unwrap();
    assert!(st_bad_g.project_path.is_none());
    assert!(st_bad_g.global_installed && !st_bad_g.global_enabled && !st_bad_g.global_up_to_date);

    fs::write(gdir.join("plugin.json"), b"{}").unwrap();
    let st_empty_g = status_in(&home, None).unwrap();
    assert!(
        st_empty_g.global_installed && st_empty_g.global_enabled && !st_empty_g.global_up_to_date
    );

    // status_in: 仅 .agents/plugins.json -> needs_update; 无效 UTF-8 -> not_synced
    let p_str = proj.to_string_lossy().to_string();
    fs::create_dir_all(proj.join(".agents")).unwrap();
    fs::write(proj.join(".agents/plugins.json"), [0xFFu8, 0xFE]).unwrap();
    fs::write(proj.join("AGENTS.md"), [0xFFu8, 0xFE]).unwrap();
    fs::write(proj.join("CLAUDE.md"), [0xFFu8, 0xFE]).unwrap();
    let st_utf8 = status_in(&home, Some(&p_str)).unwrap();
    assert_eq!(st_utf8.project_state, "not_synced");

    // sync_project_in: 三个文件的无效 UTF-8 预检拒绝
    assert!(sync_project_in(&home, &p_str, false)
        .unwrap_err()
        .contains(".agents/plugins.json is not valid UTF-8"));
    fs::write(
        proj.join(".agents/plugins.json"),
        merge_project_plugins_json(None).unwrap(),
    )
    .unwrap();
    assert!(sync_project_in(&home, &p_str, false)
        .unwrap_err()
        .contains("AGENTS.md is not valid UTF-8"));
    fs::remove_file(proj.join("AGENTS.md")).unwrap();
    // 仅有 plugins.json -> needs_update
    assert_eq!(
        status_in(&home, Some(&p_str)).unwrap().project_state,
        "needs_update"
    );
    assert!(sync_project_in(&home, &p_str, true)
        .unwrap_err()
        .contains("CLAUDE.md is not valid UTF-8"));

    // status_in & sync_project_in: malformed / absent / stale CLAUDE.md 与 malformed AGENTS.md
    fs::remove_file(proj.join(".agents/plugins.json")).unwrap();
    fs::write(proj.join("CLAUDE.md"), "plain text without marker").unwrap();
    assert_eq!(
        status_in(&home, Some(&p_str)).unwrap().project_state,
        "not_synced"
    );
    fs::write(proj.join("CLAUDE.md"), format!("{MARKER_START}\nunclosed")).unwrap();
    let st_bad_claude = status_in(&home, Some(&p_str)).unwrap();
    assert_eq!(st_bad_claude.project_state, "needs_update");
    assert!(st_bad_claude.project_has_claude_md);
    assert!(sync_project_in(&home, &p_str, true)
        .unwrap_err()
        .contains("mismatched"));

    fs::write(
        proj.join("CLAUDE.md"),
        format!("{MARKER_START}\nstale\n{MARKER_END}"),
    )
    .unwrap();
    fs::write(proj.join("AGENTS.md"), format!("{MARKER_START}\nbroken")).unwrap();
    fs::write(
        proj.join(".agents/plugins.json"),
        merge_project_plugins_json(None).unwrap(),
    )
    .unwrap();
    let st_bad_agents = status_in(&home, Some(&p_str)).unwrap();
    assert_eq!(st_bad_agents.project_state, "needs_update");
    assert!(st_bad_agents.project_version.is_none());
}

#[test]
fn readonly_commands_and_scope_denied_sync_never_touch_real_home() {
    let tmp = TempDirGuard::new("cmd-ro");
    assert!(require_home_dir().is_ok());

    crate::fs_scope::with_test_scope_override(false, None, || {
        let st_none = tauri::async_runtime::block_on(writer_plugin_status(None)).unwrap();
        assert_eq!(st_none.plugin_name, WRITER_PLUGIN_NAME);
        assert!(st_none.project_path.is_none());

        let st_proj = tauri::async_runtime::block_on(writer_plugin_status(Some(
            tmp.path.to_string_lossy().to_string(),
        )))
        .unwrap();
        assert!(st_proj.project_path.is_some());
    });

    // 严格作用域下拒绝写入，在接触真实 home 前即返回错误
    crate::fs_scope::with_test_scope_override(true, None, || {
        let err = tauri::async_runtime::block_on(writer_plugin_sync_project(
            tmp.path.to_string_lossy().to_string(),
            Some(false),
        ))
        .unwrap_err();
        assert!(err.contains("FS_SCOPE_DENIED"));
    });
}

#[tokio::test]
async fn async_commands_reject_when_app_is_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    assert!(writer_plugin_status(None).await.is_err());
    assert!(
        writer_plugin_sync_project("/tmp/proj".to_string(), Some(false))
            .await
            .is_err()
    );
    assert!(writer_plugin_install_global(Some(false)).await.is_err());
}

#[test]
fn symlinked_target_and_legacy_file_rejected_and_sync_command_missing_proj_safe() {
    let mut tmp = TempDirGuard::new("symlink-legacy");
    let home = tmp.path.join("home");
    let proj = tmp.path.join("proj");
    let outside = tmp.path.join("outside");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("secret.md");
    fs::write(&outside_file, b"secret").unwrap();

    // 符号链接目标文件在 read_regular_file_if_present 与 legacy 清理路径均必须拒绝。
    let link_file = proj.join("linked.md");
    let linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_file, &link_file).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(&outside_file, &link_file).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            false
        }
    };
    if linked {
        let err = read_regular_file_if_present(&proj, &link_file).unwrap_err();
        assert!(
            err.to_ascii_lowercase()
                .contains("symlink or reparse point rejected"),
            "{err}"
        );
    }

    let iso = isolated_plugin_dir(&home);
    let legacy_rel = LEGACY_AGENT_PLAYBOOK_PATHS[0];
    let mut legacy_path = iso.clone();
    for seg in legacy_rel.split('/') {
        legacy_path.push(seg);
    }
    fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
    let legacy_linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_file, &legacy_path).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(&outside_file, &legacy_path).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            false
        }
    };
    if legacy_linked {
        let mut w = Vec::new();
        let mut u = Vec::new();
        let err = write_plugin_bundle(&home, &iso, None, &mut w, &mut u).unwrap_err();
        assert!(
            err.contains("Refusing to remove symlinked legacy file")
                || err
                    .to_ascii_lowercase()
                    .contains("symlink or reparse point rejected"),
            "{err}"
        );
    }

    // Also test junction/symlink directory at legacy path on Windows/Unix.
    if !legacy_linked {
        #[cfg(any(windows, unix))]
        {
            #[cfg(windows)]
            let dir_linked = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &legacy_path.to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            #[cfg(unix)]
            let dir_linked = std::os::unix::fs::symlink(&outside, &legacy_path).is_ok();
            if dir_linked {
                tmp.register_junction(legacy_path.clone());
                let mut w = Vec::new();
                let mut u = Vec::new();
                let err = write_plugin_bundle(&home, &iso, None, &mut w, &mut u).unwrap_err();
                assert!(
                    err.contains("symlink or reparse point rejected")
                        || err.contains("Refusing to remove symlinked legacy file"),
                    "{err}"
                );
            }
        }
    }

    // writer_plugin_sync_project 对不存在路径在接触真实 home 前即失败。
    let absent = tmp.path.join("never-exists-proj");
    crate::fs_scope::with_test_scope_override(false, None, || {
        let err = tauri::async_runtime::block_on(writer_plugin_sync_project(
            absent.to_string_lossy().to_string(),
            Some(true),
        ))
        .unwrap_err();
        assert!(err.contains("does not exist"), "{err}");
    });
}

#[cfg(unix)]
#[test]
fn unix_enotdir_and_unreadable_file_branches() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("unix-errs");
    let proj = tmp.path.join("proj");
    fs::create_dir_all(&proj).unwrap();

    let reg = proj.join("reg");
    fs::write(&reg, b"x").unwrap();
    let err_inspect = read_regular_file_if_present(&proj, &reg.join("child")).unwrap_err();
    assert!(err_inspect.contains("Failed to inspect"), "{err_inspect}");

    let secret = proj.join("unreadable.md");
    fs::write(&secret, b"data").unwrap();
    let orig = fs::metadata(&secret).unwrap().permissions().mode();
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
    let res = read_regular_file_if_present(&proj, &secret);
    fs::set_permissions(&secret, fs::Permissions::from_mode(orig)).unwrap();
    if let Err(err) = res {
        assert!(err.contains("Failed to read"), "{err}");
    }

    // 只读 legacy agents 目录 -> remove_file 失败
    let home = tmp.path.join("home");
    let iso = isolated_plugin_dir(&home);
    let legacy_rel = LEGACY_AGENT_PLAYBOOK_PATHS[0];
    let mut legacy_path = iso.clone();
    for seg in legacy_rel.split('/') {
        legacy_path.push(seg);
    }
    let legacy_dir = legacy_path.parent().unwrap().to_path_buf();
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(&legacy_path, b"old").unwrap();
    let dir_orig = fs::metadata(&legacy_dir).unwrap().permissions().mode();
    fs::set_permissions(&legacy_dir, fs::Permissions::from_mode(0o555)).unwrap();
    let mut w = Vec::new();
    let mut u = Vec::new();
    let rm_res = write_plugin_bundle(&home, &iso, None, &mut w, &mut u);
    fs::set_permissions(&legacy_dir, fs::Permissions::from_mode(dir_orig)).unwrap();
    if let Err(err) = rm_res {
        assert!(err.contains("Failed to remove legacy file"), "{err}");
    }
}
