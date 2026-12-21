// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
#[cfg(unix)]
use crate::tauri_test_harness::global_test_serial;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-proj-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
struct ModeRestoreGuard {
    entries: Vec<(PathBuf, u32)>,
}

#[cfg(unix)]
impl ModeRestoreGuard {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    fn set_mode(&mut self, path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        let orig = fs::metadata(path)
            .expect("stat before chmod")
            .permissions()
            .mode();
        self.entries.push((path.to_path_buf(), orig));
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
    }
}

#[cfg(unix)]
impl Drop for ModeRestoreGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        for (path, mode) in self.entries.drain(..).rev() {
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode));
        }
    }
}

#[test]
fn w3c5_write_project_file_parent_blocker_and_obsidian_blocker() {
    let dir = DirGuard::new("blockers");

    // L605: write_project_file fails create_dir_all when parent is a regular file
    let file_as_parent = dir.0.join("parent-file");
    fs::write(&file_as_parent, b"blocker").unwrap();
    let err_parent = write_project_file(file_as_parent.join("child.md"), "hello")
        .map(|_| ())
        .expect_err("file parent must fail write_project_file");
    assert!(
        err_parent.contains("Failed to create parent dirs")
            || err_parent.contains("读取父目录元数据失败")
            || err_parent.contains("读取项目文件元数据失败"),
        "{err_parent}"
    );

    // L613: bootstrap_obsidian_config fails when .obsidian is a regular file
    let obs_blk = dir.0.join("obs-blk");
    fs::create_dir_all(&obs_blk).unwrap();
    fs::write(obs_blk.join(".obsidian"), b"not-a-dir").unwrap();
    let err_obs = bootstrap_obsidian_config(&obs_blk)
        .map(|_| ())
        .expect_err("file .obsidian must fail bootstrap");
    assert!(err_obs.contains("Failed to create .obsidian"), "{err_obs}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_project_symlinks_enotdir_and_permission_errors() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("unix-proj");
    let root = dir.0.clone();
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let reg_file = root.join("regular-file");
    fs::write(&reg_file, b"x").unwrap();

    // L211: create_project_impl hits ENOTDIR inspecting parent path file/child
    let err_parent = create_project_impl(
        "demo".to_string(),
        reg_file.join("child").to_string_lossy().to_string(),
    )
    .map(|_| ())
    .expect_err("ENOTDIR parent must fail create_project_impl");
    assert!(
        err_parent.contains("检查项目父目录") || err_parent.contains("不是目录"),
        "{err_parent}"
    );

    // L511: validate_wiki_project_root hits ENOTDIR on file/child
    let err_root = validate_wiki_project_root(&reg_file.join("child"))
        .map(|_| ())
        .expect_err("ENOTDIR root must fail validate_wiki_project_root");
    assert!(err_root.contains("读取项目根目录"), "{err_root}");

    // L479: validate_open_file_location_target rejects symlink target
    let proj_ok = root.join("proj-ok");
    fs::create_dir_all(proj_ok.join("QM")).unwrap();
    fs::write(proj_ok.join("schema.md"), b"# schema\n").unwrap();
    let sym_file = proj_ok.join("sym.md");
    symlink(outside.join("secret.md"), &sym_file).unwrap();
    let err_reveal = validate_open_file_location_target(&sym_file.to_string_lossy())
        .map(|_| ())
        .expect_err("symlink reveal target must fail");
    assert!(
        err_reveal.contains("symlink") || err_reveal.contains("符号链接"),
        "{err_reveal}"
    );

    // L601: write_project_file rejects symlink target
    let sym_write = root.join("sym-write.md");
    symlink(outside.join("target.md"), &sym_write).unwrap();
    let err_wpf = write_project_file(sym_write, "content")
        .map(|_| ())
        .expect_err("symlink write_project_file must fail");
    assert!(err_wpf.contains("符号链接或重解析点"), "{err_wpf}");

    // Non-root chmod tests with reverse-order ModeRestoreGuard
    let mut modes = ModeRestoreGuard::new();

    // L234: chmod 0o000 parent_path allows symlink_metadata(parent_path) but fails symlink_metadata(parent_path/name)
    let locked_parent = root.join("locked-parent");
    fs::create_dir_all(&locked_parent).unwrap();
    modes.set_mode(&locked_parent, 0o000);
    if fs::symlink_metadata(locked_parent.join("newproj")).is_err() {
        let err_l234 = create_project_impl(
            "newproj".to_string(),
            locked_parent.to_string_lossy().to_string(),
        )
        .map(|_| ())
        .expect_err("unsearchable parent must fail target stat");
        assert!(err_l234.contains("检查项目目标路径"), "{err_l234}");
    }

    // L538: chmod 0o000 project root fails inspect_marker(schema.md)
    let locked_root = root.join("locked-root");
    fs::create_dir_all(&locked_root).unwrap();
    modes.set_mode(&locked_root, 0o000);
    if fs::symlink_metadata(locked_root.join("schema.md")).is_err() {
        let err_l538 = validate_wiki_project_root(&locked_root)
            .map(|_| ())
            .expect_err("unsearchable root must fail marker inspect");
        assert!(err_l538.contains("读取项目标记"), "{err_l538}");
    }

    // L381-383: unreadable batch recovery journal triggers warning in open_project_core
    let rec_proj = root.join("rec-proj");
    fs::create_dir_all(rec_proj.join("QM")).unwrap();
    fs::write(rec_proj.join("schema.md"), b"# schema\n").unwrap();
    let journal = rec_proj.join(".nb-batch-journal-w3c5.json");
    fs::write(&journal, b"{}").unwrap();
    modes.set_mode(&journal, 0o000);
    if fs::read(&journal).is_err() {
        let opened = open_project_core(&rec_proj.to_string_lossy(), None)
            .expect("batch recovery warning must not block open_project_core");
        assert_eq!(opened.name, "rec-proj");
    }
}

#[test]
fn w3c6_bootstrap_obsidian_config_fails_on_each_json_dir_blocker() {
    let dir = DirGuard::new("w3c6-obs");

    // L626 / L632 / L644: directory at each config JSON forces write_project_file failure.
    for file_name in ["app.json", "appearance.json", "core-plugins.json"] {
        let proj = dir.0.join(format!("obs-{file_name}"));
        fs::create_dir_all(proj.join(".obsidian").join(file_name)).expect("mkdir blocker");
        let err = bootstrap_obsidian_config(&proj)
            .expect_err("directory at obsidian json must fail bootstrap");
        assert!(err.contains("Failed to write file"), "{file_name}: {err}");
    }
}

#[cfg(unix)]
#[test]
fn w3c6_unix_prepare_project_open_rejects_legacy_symlink_migration() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c6-prep-sym");
    let proj = dir.0.join("proj");
    let outside = dir.0.join("outside");
    fs::create_dir_all(proj.join("QM")).expect("mkdir QM");
    fs::create_dir_all(&outside).expect("mkdir outside");
    fs::write(proj.join("schema.md"), b"# schema\n").expect("write schema");
    symlink(&outside, proj.join(".llm-wiki")).expect("symlink legacy dir");

    // L323: prepare_project_open passes root validation then fails in migrate_project_dirs.
    let err = prepare_project_open(&proj.to_string_lossy())
        .expect_err("symlink .llm-wiki must fail prepare_project_open");
    assert!(err.contains("符号链接") || err.contains("symlink"), "{err}");
}

#[cfg(unix)]
#[test]
fn w3c7_unix_project_readonly_parent_and_root_errors() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c7-ro-proj");
    let mut modes = ModeRestoreGuard::new();
    let root = dir.0.clone();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    let ro_parent = root.join("ro_parent");
    fs::create_dir_all(&ro_parent).expect("mkdir ro_parent");
    modes.set_mode(&ro_parent, 0o555);
    let probe = ro_parent.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
        return;
    }

    // L258: create_project_impl fails creating raw/sources under 0o555 parent.
    let err_create =
        create_project_impl("demo".to_string(), ro_parent.to_string_lossy().to_string())
            .map(|_| ())
            .expect_err("0o555 parent must fail create_project_impl");
    assert!(err_create.contains("创建目录"), "{err_create}");

    // L605: write_project_file fails create_dir_all under 0o555 parent.
    let err_wpf = write_project_file(ro_parent.join("newsub/f.md"), "x")
        .expect_err("0o555 parent must fail write_project_file");
    assert!(
        err_wpf.contains("Failed to create parent dirs"),
        "{err_wpf}"
    );

    // L585: validate_wiki_project_root fails auto-creating schema.md in 0o555 project root.
    let ro_proj = root.join("ro_proj");
    fs::create_dir_all(ro_proj.join(KNOWLEDGE_DIR)).expect("mkdir QM");
    modes.set_mode(&ro_proj, 0o555);
    let err_val = validate_wiki_project_root(&ro_proj)
        .expect_err("0o555 project without schema.md must fail");
    assert!(err_val.contains("自动创建 schema.md 失败"), "{err_val}");
}

#[test]
fn w3c8_asset_scope_runtime_hooks_and_bootstrap_blockers() {
    let dir = DirGuard::new("w3c8-hooks-blk");

    // L112-149: allow_project_asset_scope_with missing root + allow_dir Err (and existing Ok/Err).
    let mut calls = Vec::new();
    allow_project_asset_scope_with(&dir.0, &mut |p, recursive| {
        calls.push((p.to_path_buf(), recursive));
        Ok(())
    });
    assert!(!calls.is_empty());
    assert!(calls.iter().all(|(_, r)| *r));
    allow_project_asset_scope_with(&dir.0, &mut |_, _| Err("canon scope denied".to_string()));

    let missing = dir.0.join("missing-root");
    let mut fallback_calls = Vec::new();
    allow_project_asset_scope_with(&missing, &mut |p, recursive| {
        fallback_calls.push((p.to_path_buf(), recursive));
        Ok(())
    });
    assert_eq!(fallback_calls, vec![(missing.clone(), true)]);
    let mut err_calls = 0usize;
    allow_project_asset_scope_with(&missing, &mut |_, _| {
        err_calls += 1;
        Err("fallback scope denied".to_string())
    });
    assert_eq!(err_calls, 1);

    // L338-350: apply_project_runtime_hooks_with invokes allow_scope and tolerates watcher Err.
    let mut scoped = Vec::new();
    let mut watched = Vec::new();
    apply_project_runtime_hooks_with(
        "/tmp/w3c8-project",
        &mut |p| scoped.push(p.to_path_buf()),
        &mut |p| {
            watched.push(p.to_string());
            Err("watcher unavailable".to_string())
        },
    );
    assert_eq!(scoped, vec![PathBuf::from("/tmp/w3c8-project")]);
    assert_eq!(watched, vec!["/tmp/w3c8-project".to_string()]);

    let mut watched_ok = 0usize;
    apply_project_runtime_hooks_with("/tmp/w3c8-project-ok", &mut |_| {}, &mut |_| {
        watched_ok += 1;
        Ok(())
    });
    assert_eq!(watched_ok, 1);

    // L589-592: validate_wiki_project_root fails create_dir_all when QM is a regular file.
    let qm_file_proj = dir.0.join("qm-file-proj");
    fs::create_dir_all(&qm_file_proj).expect("mkdir qm_file_proj");
    fs::write(qm_file_proj.join("schema.md"), b"# schema\n").expect("write schema");
    fs::write(qm_file_proj.join(KNOWLEDGE_DIR), b"not-a-dir").expect("write QM file");
    let err_qm = validate_wiki_project_root(&qm_file_proj)
        .expect_err("regular file QM must fail create_dir_all");
    assert!(err_qm.contains("自动创建 wiki 目录失败"), "{err_qm}");

    // L660-663: when .novel/status.json is a directory, status_path.exists() is true so bootstrap returns Ok(()).
    let status_dir_proj = dir.0.join("status-dir-proj");
    fs::create_dir_all(status_dir_proj.join(".novel").join("status.json"))
        .expect("mkdir status.json dir");
    bootstrap_novel_status(&status_dir_proj)
        .expect("existing directory at status.json short-circuits exists()");

    // L700-703: when .novel is a regular file, status_path.exists() is false and write_project_file fails.
    let novel_file_proj = dir.0.join("novel-file-proj");
    fs::create_dir_all(&novel_file_proj).expect("mkdir novel_file_proj");
    fs::write(novel_file_proj.join(".novel"), b"not-a-dir").expect("write .novel file");
    let err_status_file = bootstrap_novel_status(&novel_file_proj)
        .expect_err("regular file .novel must fail bootstrap_novel_status");
    assert!(!err_status_file.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c8_unix_bootstrap_novel_status_readonly_novel_dir_fails_write() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c8-status-ro");
    let mut modes = ModeRestoreGuard::new();
    let novel_dir = dir.0.join(".novel");
    fs::create_dir_all(&novel_dir).expect("mkdir .novel");
    modes.set_mode(&novel_dir, 0o555);
    let probe = novel_dir.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
        return;
    }

    // L700-703: status.json missing inside 0o555 .novel reaches serialize + write_project_file Err.
    let err = bootstrap_novel_status(&dir.0)
        .expect_err("0o555 .novel dir must fail bootstrap_novel_status write");
    assert!(err.contains("Failed to write file"), "{err}");
}
