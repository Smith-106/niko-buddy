// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
    #[cfg(unix)]
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-wplugin-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            #[cfg(unix)]
            links: Vec::new(),
        }
    }

    fn canon(&self) -> PathBuf {
        fs::canonicalize(&self.path).expect("canonicalize temp dir")
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        for link in self.links.drain(..).rev() {
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c3_write_managed_file_bundle_and_dir_error_branches() {
    let tmp = TempDirGuard::new("errs");
    let root = tmp.canon();
    let mut written = Vec::new();
    let mut unchanged = Vec::new();

    // 1) probe_dir_writable 在不存在目录报错
    assert!(probe_dir_writable(&root.join("missing-dir"), "Missing").is_err());

    // 2) write_managed_file: parent 是普通文件导致 create_dir_all 失败
    let blocker = root.join("blocker");
    fs::write(&blocker, b"x").unwrap();
    assert!(write_managed_file(
        &root,
        &blocker.join("child.md"),
        b"abc",
        &mut written,
        &mut unchanged
    )
    .is_err());

    // 3) write_managed_file: target 是目录导致 read_regular_file_if_present 报错
    let target_dir = root.join("target-as-dir");
    fs::create_dir_all(&target_dir).unwrap();
    assert!(write_managed_file(&root, &target_dir, b"abc", &mut written, &mut unchanged).is_err());

    // 4) write_managed_file: 首次写入 -> 二次相同 unchanged -> 更新写入
    let managed = root.join("sub/doc.md");
    write_managed_file(&root, &managed, b"v1", &mut written, &mut unchanged).unwrap();
    assert_eq!(written.len(), 1);
    write_managed_file(&root, &managed, b"v1", &mut written, &mut unchanged).unwrap();
    assert_eq!(unchanged.len(), 1);
    write_managed_file(&root, &managed, b"v2", &mut written, &mut unchanged).unwrap();
    assert_eq!(written.len(), 2);

    // 5) write_plugin_bundle: plugin_dir 被普通文件占用
    assert!(write_plugin_bundle(&root, &blocker, None, &mut written, &mut unchanged).is_err());

    // 6) install_global_in / sync_project_in / status_in: home 不存在或为文件
    let missing_home = root.join("no-home");
    assert!(status_in(&missing_home, None).is_err());
    assert!(install_global_in(&missing_home, false).is_err());
    assert!(sync_project_in(&missing_home, &root.to_string_lossy(), false).is_err());

    // 7) install_global_in: global_dir 被普通文件占用
    let home = root.join("home");
    let global_parent = home.join(".gemini/config/plugins");
    fs::create_dir_all(&global_parent).unwrap();
    fs::write(global_parent.join(WRITER_PLUGIN_NAME), b"file-blocks-dir").unwrap();
    assert!(install_global_in(&home, true).is_err());
}

#[test]
fn w3c3_status_and_sync_cover_global_manifest_variants_and_marker_failures() {
    let tmp = TempDirGuard::new("status-sync");
    let root = tmp.canon();
    let home = root.join("home");
    let proj = root.join("proj");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&proj).unwrap();

    // 1) global plugin.json 不含 disabled 字段 -> enabled 默认 true，但缺其他文件 -> up_to_date = false
    let g_dir = global_plugin_dir(&home);
    fs::create_dir_all(&g_dir).unwrap();
    fs::write(
        g_dir.join("plugin.json"),
        br#"{"name":"niko-buddy-writer"}"#,
    )
    .unwrap();
    let st_g = status_in(&home, None).expect("status with minimal manifest");
    assert!(st_g.global_installed);
    assert!(st_g.global_enabled);
    assert!(!st_g.global_up_to_date);

    // 2) global plugin.json 为损坏 JSON -> global_installed = true, global_enabled = false, up_to_date = false
    fs::write(g_dir.join("plugin.json"), b"{bad-json").unwrap();
    let st_bad = status_in(&home, None).expect("status with corrupt manifest");
    assert!(st_bad.global_installed);
    assert!(!st_bad.global_enabled);
    assert!(!st_bad.global_up_to_date);

    // 3) project AGENTS.md 含重复标记 / CLAUDE.md 含反转标记 -> sync_project_in fail-closed 拒绝
    let dup = format!("{MARKER_START}\n{MARKER_START}\n{MARKER_END}");
    fs::write(proj.join("AGENTS.md"), dup).unwrap();
    assert!(sync_project_in(&home, &proj.to_string_lossy(), false).is_err());

    fs::write(proj.join("AGENTS.md"), "# User header\n").unwrap();
    let reversed = format!("{MARKER_END}\n{MARKER_START}");
    fs::write(proj.join("CLAUDE.md"), reversed).unwrap();
    assert!(sync_project_in(&home, &proj.to_string_lossy(), true).is_err());
    fs::remove_file(proj.join("CLAUDE.md")).unwrap();

    // 4) sync_project_in (include_claude_md = false) 成功保留用户内容并报 synced
    let sync_ok = sync_project_in(&home, &proj.to_string_lossy(), false).expect("sync ok");
    assert!(sync_ok.agents_md_preserved_user_content);
    assert_eq!(sync_ok.status.project_state, "synced");
    assert!(!sync_ok.status.project_has_claude_md);

    // 5) 破坏 .agents/plugins.json -> 状态退回 needs_update
    fs::write(proj.join(".agents/plugins.json"), b"{bad").unwrap();
    let st_broken = status_in(&home, Some(&proj.to_string_lossy())).unwrap();
    assert_eq!(st_broken.project_state, "needs_update");

    // 6) 损坏隔离目录插件文件 -> 即使 project 标记完好也为 needs_update
    fs::write(
        proj.join(".agents/plugins.json"),
        serde_json::json!({"entries": [{"path": ISOLATED_PLUGIN_ROOT_REF}]}).to_string(),
    )
    .unwrap();
    fs::write(isolated_plugin_dir(&home).join("plugin.json"), b"{stale").unwrap();
    let st_stale = status_in(&home, Some(&proj.to_string_lossy())).unwrap();
    assert!(!st_stale.isolated_plugin_up_to_date);
    assert_eq!(st_stale.project_state, "needs_update");

    // 7) project_path 指向普通文件 -> validate_existing_dir_root 拒绝
    let reg_proj = root.join("not-a-dir.txt");
    fs::write(&reg_proj, b"x").unwrap();
    assert!(status_in(&home, Some(&reg_proj.to_string_lossy())).is_err());
    assert!(sync_project_in(&home, &reg_proj.to_string_lossy(), false).is_err());
}

#[cfg(unix)]
#[test]
fn w3c3_symlink_ancestor_guards_reject_bundle_and_status_unix() {
    let mut tmp = TempDirGuard::new("unix-sym");
    let root = tmp.canon();
    let home = root.join("home");
    let outside = root.join("outside");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(home.join(".niko-buddy")).unwrap();

    // isolated plugin parent 指向外部目录 -> is_plugin_bundle_up_to_date 返回 false, write_plugin_bundle 拒绝
    let link_parent = home.join(".niko-buddy/agy-plugin");
    std::os::unix::fs::symlink(&outside, &link_parent).unwrap();
    tmp.register_link(link_parent);

    let iso = isolated_plugin_dir(&home);
    assert!(!is_plugin_bundle_up_to_date(&home, &iso, None));
    let mut written = Vec::new();
    let mut unchanged = Vec::new();
    assert!(write_plugin_bundle(&home, &iso, None, &mut written, &mut unchanged).is_err());
}

#[test]
fn w3c3_async_commands_reject_out_of_scope_without_touching_home() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    crate::app_lock::__set_unlocked_for_test(true);
    tauri::async_runtime::block_on(async {
        // 真正 await 作用域拒绝路径（不触碰真实 HOME）
        #[cfg(windows)]
        let outside = r"C:\Windows\System32\niko-wp-scope-deny".to_string();
        #[cfg(not(windows))]
        let outside = "/etc/niko-wp-scope-deny".to_string();
        let err_s = writer_plugin_status(Some(outside.clone()))
            .await
            .expect_err("status must deny out-of-scope");
        assert!(err_s.contains("FS_SCOPE_DENIED"), "got: {err_s}");
        let err_y = writer_plugin_sync_project(outside, Some(false))
            .await
            .expect_err("sync must deny out-of-scope");
        assert!(err_y.contains("FS_SCOPE_DENIED"), "got: {err_y}");
    });
}
