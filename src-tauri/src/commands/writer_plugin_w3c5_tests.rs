// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-wp-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_writer_plugin_non_file_collisions_cross_platform() {
    let tmp = TempDirGuard::new("collisions");
    let home = tmp.0.join("home");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&proj).unwrap();

    // 1) write_plugin_bundle fails when plugin_dir/plugin.json is a directory (L274)
    let plugin_dir = tmp.0.join("plugin");
    fs::create_dir_all(plugin_dir.join("plugin.json")).unwrap();
    let mut written = Vec::new();
    let mut unchanged = Vec::new();
    assert!(write_plugin_bundle(&tmp.0, &plugin_dir, None, &mut written, &mut unchanged).is_err());

    // 2) sync_project_in fails when AGENTS.md is a directory (L651)
    let proj_agents = tmp.0.join("proj-agents-dir");
    fs::create_dir_all(proj_agents.join("AGENTS.md")).unwrap();
    assert!(sync_project_in(&home, &proj_agents.to_string_lossy(), false).is_err());

    // 3) sync_project_in fails when CLAUDE.md is a directory with include_claude_md=true (L665)
    let proj_claude = tmp.0.join("proj-claude-dir");
    fs::create_dir_all(proj_claude.join("CLAUDE.md")).unwrap();
    assert!(sync_project_in(&home, &proj_claude.to_string_lossy(), true).is_err());

    // 4) sync_project_in fails when isolated_plugin_dir(&home)/plugin.json is a directory (L692)
    let bad_home = tmp.0.join("bad-home");
    fs::create_dir_all(isolated_plugin_dir(&bad_home).join("plugin.json")).unwrap();
    assert!(sync_project_in(&bad_home, &proj.to_string_lossy(), false).is_err());
}

#[tokio::test]
async fn w3c5_writer_plugin_install_global_rejects_when_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    // Do NOT invoke unlocked against the real user HOME (~/.gemini/config/plugins/).
    let err = writer_plugin_install_global(Some(false))
        .await
        .expect_err("must reject when app is locked");
    assert!(err.contains("[app_lock]"), "unexpected error: {err}");
}

struct EnvVarGuard {
    saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
}

impl EnvVarGuard {
    fn capture(keys: &[&'static str]) -> Self {
        let saved = keys.iter().map(|&k| (k, std::env::var_os(k))).collect();
        Self { saved }
    }
}

impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        for (key, value) in self.saved.drain(..) {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
    }
}

#[tokio::test]
async fn w3c6_writer_plugin_commands_missing_and_temp_home() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _env = EnvVarGuard::capture(&["HOME", "USERPROFILE"]);

    let tmp = TempDirGuard::new("cmd-home");
    let temp_home = tmp.0.join("home");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&temp_home).unwrap();
    fs::create_dir_all(&proj).unwrap();
    let proj_str = proj.to_string_lossy().to_string();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp root");

    // 1) Missing HOME/USERPROFILE hits require_home_dir()? (L790, L808, L824)
    std::env::remove_var("HOME");
    std::env::remove_var("USERPROFILE");
    assert!(writer_plugin_status(None)
        .await
        .expect_err("status without home")
        .to_ascii_lowercase()
        .contains("home"));
    assert!(writer_plugin_sync_project(proj_str.clone(), Some(false))
        .await
        .expect_err("sync without home")
        .to_ascii_lowercase()
        .contains("home"));
    assert!(writer_plugin_install_global(Some(false))
        .await
        .expect_err("install_global without home")
        .to_ascii_lowercase()
        .contains("home"));

    // 2) Isolated temp HOME hits unlocked status/sync/install_global (L822-827)
    std::env::set_var("HOME", &temp_home);
    let st = writer_plugin_status(Some(proj_str.clone()))
        .await
        .expect("status with temp home");
    assert_eq!(st.project_state, "not_synced");

    let synced = writer_plugin_sync_project(proj_str, Some(true))
        .await
        .expect("sync_project with temp home");
    assert!(synced.ok);
    assert!(synced.include_claude_md);

    let g1 = writer_plugin_install_global(None)
        .await
        .expect("install_global default disabled");
    assert!(g1.ok);
    assert!(g1.disabled);
    assert!(!g1.enabled);
    assert!(temp_home
        .join(".gemini/config/plugins/niko-buddy-writer/plugin.json")
        .is_file());
    assert!(!temp_home.join(".gemini/config/config.json").exists());

    let g2 = writer_plugin_install_global(Some(false))
        .await
        .expect("install_global idempotent");
    assert!(g2.ok);
    assert!(g2.disabled);
}

#[test]
fn w3c6_writer_plugin_validate_dir_root_rejects_traversal_and_non_dir() {
    let tmp = TempDirGuard::new("validate-root");
    let plain = tmp.0.join("plain.txt");
    fs::write(&plain, b"x").unwrap();

    assert!(validate_existing_dir_root("a/../b", "projectPath").is_err());
    assert!(validate_existing_dir_root(&plain.to_string_lossy(), "projectPath").is_err());
    assert!(validate_existing_dir_root("relative/path", "projectPath").is_err());
}

#[cfg(unix)]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);

    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) -> std::io::Result<()> {
            let orig = fs::symlink_metadata(path)?.permissions().mode();
            fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
            self.0.push((path.to_path_buf(), orig));
            Ok(())
        }
    }

    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.iter().rev() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(*mode));
            }
        }
    }

    #[test]
    fn w3c5_unix_writer_plugin_symlink_enotdir_and_permission_guards() {
        let tmp = TempDirGuard::new("unix-wp");
        let root = tmp.0.join("root");
        let outside = tmp.0.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("secret.md");
        fs::write(&outside_file, b"secret").unwrap();

        // 1) read_regular_file_if_present rejects symlink target file (L194)
        let sym_file = root.join("link.md");
        std::os::unix::fs::symlink(&outside_file, &sym_file).unwrap();
        let err = read_regular_file_if_present(&root, &sym_file)
            .expect_err("symlink file must be rejected");
        assert!(
            err.to_ascii_lowercase().contains("symlink"),
            "unexpected error: {err}"
        );

        // 2) read_regular_file_if_present ENOTDIR when parent is a regular file (L212-213)
        let file_as_dir = root.join("plain-file");
        fs::write(&file_as_dir, b"not-a-dir").unwrap();
        let err = read_regular_file_if_present(&root, &file_as_dir.join("child.md"))
            .expect_err("regular-file parent must fail with ENOTDIR");
        assert!(
            err.contains("Failed to inspect") || err.contains("Not a directory"),
            "unexpected error: {err}"
        );

        // 3) write_managed_file rejects symlink ancestor (L226/L228/L234)
        let sym_dir = root.join("sym-dir");
        std::os::unix::fs::symlink(&outside, &sym_dir).unwrap();
        let mut written = Vec::new();
        let mut unchanged = Vec::new();
        assert!(write_managed_file(
            &root,
            &sym_dir.join("nested/out.md"),
            b"data",
            &mut written,
            &mut unchanged
        )
        .is_err());

        // 4) write_plugin_bundle rejects symlink ancestor (L255)
        assert!(write_plugin_bundle(
            &root,
            &sym_dir.join("plugin"),
            None,
            &mut written,
            &mut unchanged
        )
        .is_err());

        // 5) write_plugin_bundle fails with ENOTDIR when legacy `agents` is a regular file (L296-297)
        let p_legacy_file = tmp.0.join("plugin-legacy-file");
        fs::create_dir_all(&p_legacy_file).unwrap();
        fs::write(p_legacy_file.join("agents"), b"not-a-dir").unwrap();
        let err = write_plugin_bundle(&tmp.0, &p_legacy_file, None, &mut written, &mut unchanged)
            .expect_err("legacy agents as regular file must fail");
        assert!(
            err.contains("Failed to inspect legacy file") || err.contains("Not a directory"),
            "unexpected error: {err}"
        );

        // Permission-based checks (skip cleanly if running as root).
        let unwrite_dir = tmp.0.join("ro-dir");
        fs::create_dir_all(&unwrite_dir).unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&unwrite_dir, 0o555).unwrap();
        if fs::write(unwrite_dir.join(".probe"), b"x").is_ok() {
            return;
        }

        // write_managed_file fails writing into chmod 0o555 dir (L243)
        assert!(write_managed_file(
            &tmp.0,
            &unwrite_dir.join("out.md"),
            b"data",
            &mut written,
            &mut unchanged
        )
        .is_err());

        // write_plugin_bundle fails probing chmod 0o555 dir (L261)
        assert!(
            write_plugin_bundle(&tmp.0, &unwrite_dir, None, &mut written, &mut unchanged).is_err()
        );

        // sync_project_in fails probing chmod 0o555 project dir (L638)
        let home = tmp.0.join("home-ro");
        fs::create_dir_all(&home).unwrap();
        assert!(sync_project_in(&home, &unwrite_dir.to_string_lossy(), false).is_err());
        drop(modes);

        // read_regular_file_if_present fails reading chmod 0o000 file (L208)
        let unreadable = root.join("unreadable.md");
        fs::write(&unreadable, b"x").unwrap();
        let mut rm = ModeRestoreGuard::new();
        rm.set_mode(&unreadable, 0o000).unwrap();
        if fs::read(&unreadable).is_ok() {
            return;
        }
        assert!(read_regular_file_if_present(&root, &unreadable).is_err());
        drop(rm);

        // write_plugin_bundle fails removing legacy file in chmod 0o555 agents dir (L291)
        let p_legacy_ro = tmp.0.join("plugin-legacy-ro");
        let legacy_rel = LEGACY_AGENT_PLAYBOOK_PATHS[0];
        let mut legacy_path = p_legacy_ro.clone();
        for seg in legacy_rel.split('/') {
            legacy_path.push(seg);
        }
        fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
        fs::write(&legacy_path, b"old").unwrap();
        let mut lm = ModeRestoreGuard::new();
        lm.set_mode(legacy_path.parent().unwrap(), 0o555).unwrap();
        assert!(
            write_plugin_bundle(&tmp.0, &p_legacy_ro, None, &mut written, &mut unchanged).is_err()
        );
        drop(lm);

        // sync_project_in fails creating .agents/plugins.json when .agents is chmod 0o555 (L701)
        let proj_ro_agents = tmp.0.join("proj-ro-agents");
        fs::create_dir_all(proj_ro_agents.join(".agents")).unwrap();
        let mut am = ModeRestoreGuard::new();
        am.set_mode(&proj_ro_agents.join(".agents"), 0o555).unwrap();
        assert!(sync_project_in(&home, &proj_ro_agents.to_string_lossy(), false).is_err());
    }
}
