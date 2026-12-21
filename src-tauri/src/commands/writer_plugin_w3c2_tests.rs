// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    path: PathBuf,
    links: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-wplugin-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self {
            path,
            links: Vec::new(),
        }
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = fs::remove_file(&link);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn w3c2_validate_existing_dir_root_and_read_regular_file_branches() {
    let tmp = TempDirGuard::new("validate");

    assert!(validate_existing_dir_root("", "root").is_err());
    assert!(validate_existing_dir_root("   ", "root").is_err());
    assert!(validate_existing_dir_root("/tmp/bad\0path", "root").is_err());
    assert!(validate_existing_dir_root("/tmp/bad\npath", "root").is_err());
    assert!(validate_existing_dir_root("/tmp/a/../b", "root").is_err());
    assert!(validate_existing_dir_root("relative/path", "root").is_err());

    let missing = tmp.path.join("does-not-exist");
    assert!(validate_existing_dir_root(&missing.to_string_lossy(), "root").is_err());

    let file = tmp.path.join("regular.txt");
    fs::write(&file, b"hello").expect("write file");
    assert!(validate_existing_dir_root(&file.to_string_lossy(), "root").is_err());

    let canon = validate_existing_dir_root(&tmp.path.to_string_lossy(), "root").expect("valid dir");
    assert!(canon.is_dir());
    assert!(probe_dir_writable(&canon, "root").is_ok());

    // `read_regular_file_if_present` arms: missing, regular, directory.
    assert_eq!(
        read_regular_file_if_present(&canon, &canon.join("missing.txt")),
        Ok(None)
    );
    assert_eq!(
        read_regular_file_if_present(&canon, &canon.join("regular.txt")),
        Ok(Some(b"hello".to_vec()))
    );
    let sub = canon.join("subdir");
    fs::create_dir_all(&sub).expect("mkdir sub");
    assert!(read_regular_file_if_present(&canon, &sub).is_err());

    #[cfg(unix)]
    {
        let mut tmp_unix = TempDirGuard::new("unix-validate");
        let real_dir = tmp_unix.path.join("real-dir");
        fs::create_dir_all(&real_dir).expect("mkdir real-dir");
        let link_dir = tmp_unix.path.join("link-dir");
        std::os::unix::fs::symlink(&real_dir, &link_dir).expect("symlink dir");
        tmp_unix.register_link(link_dir.clone());
        assert!(validate_existing_dir_root(&link_dir.to_string_lossy(), "root").is_err());

        let root_canon = fs::canonicalize(&tmp_unix.path).expect("canon");
        let reg = root_canon.join("reg");
        fs::write(&reg, b"x").expect("write reg");

        // Regular file as parent triggers ENOTDIR inside `read_regular_file_if_present`.
        let err = read_regular_file_if_present(&root_canon, &reg.join("child"))
            .expect_err("ENOTDIR expected");
        assert!(err.contains("Failed to inspect"));

        // Symlink file is rejected.
        let link_file = root_canon.join("link-file");
        std::os::unix::fs::symlink(&reg, &link_file).expect("symlink file");
        tmp_unix.register_link(link_file.clone());
        assert!(read_regular_file_if_present(&root_canon, &link_file).is_err());
    }
}

#[test]
fn w3c2_merge_helpers_and_marker_inspection_branches() {
    // `merge_project_plugins_json` all arms.
    let created = merge_project_plugins_json(None).expect("create new");
    assert!(project_plugins_json_has_entry(&created));
    assert_eq!(
        merge_project_plugins_json(Some(&created)).expect("idempotent"),
        created
    );
    let merged = merge_project_plugins_json(Some(r#"{"other": true}"#)).expect("merge obj");
    assert!(project_plugins_json_has_entry(&merged));
    assert!(merge_project_plugins_json(Some("{bad")).is_err());
    assert!(merge_project_plugins_json(Some("[]")).is_err());
    assert!(merge_project_plugins_json(Some(r#"{"entries": "not-array"}"#)).is_err());
    assert!(!project_plugins_json_has_entry("{bad"));

    // `inspect_marker_block` & `merge_marker_block` all arms.
    let (fresh, preserved_fresh) =
        merge_marker_block(None, PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").expect("fresh");
    assert!(!preserved_fresh);
    assert!(fresh.ends_with('\n'));

    let (blank, preserved_blank) =
        merge_marker_block(Some("   \n"), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").expect("blank");
    assert!(!preserved_blank);
    assert_eq!(blank, fresh);

    let (appended, preserved_user) =
        merge_marker_block(Some("# My Notes"), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md")
            .expect("append without trailing newline");
    assert!(preserved_user);
    assert!(appended.starts_with("# My Notes\n\n"));

    let (replaced, preserved_replace) =
        merge_marker_block(Some(&appended), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md")
            .expect("replace existing valid block");
    assert!(preserved_replace);
    assert_eq!(replaced, appended);

    // Malformed marker cases: duplicate, mismatched, reversed.
    let dup = format!("{MARKER_START}\n{MARKER_START}\n{MARKER_END}");
    assert!(matches!(
        inspect_marker_block(&dup, "AGENTS.md"),
        MarkerInspect::Malformed(_)
    ));
    let mismatch = format!("{MARKER_START}\nno end");
    assert!(merge_marker_block(Some(&mismatch), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").is_err());
    let reversed = format!("{MARKER_END}\n{MARKER_START}");
    assert!(merge_marker_block(Some(&reversed), PROJECT_AGENTS_MD_BLOCK, "AGENTS.md").is_err());
}

#[test]
fn w3c2_sync_status_global_legacy_pruning_and_fail_closed_paths() {
    let tmp = TempDirGuard::new("lifecycle");
    let home = tmp.path.join("home");
    let proj = tmp.path.join("proj");
    fs::create_dir_all(&home).expect("mkdir home");
    fs::create_dir_all(&proj).expect("mkdir proj");

    // Not synced initially.
    let st0 = status_in(&home, Some(&proj.to_string_lossy())).expect("status0");
    assert_eq!(st0.project_state, "not_synced");
    assert!(!st0.isolated_plugin_up_to_date);
    assert!(!st0.global_installed);

    // Status without project path.
    let st_none = status_in(&home, None).expect("status none");
    assert!(st_none.project_path.is_none());
    assert_eq!(st_none.project_state, "not_synced");

    // Fail-closed: malformed `.agents/plugins.json`.
    let agents_dir = proj.join(".agents");
    fs::create_dir_all(&agents_dir).expect("mkdir .agents");
    fs::write(agents_dir.join("plugins.json"), b"{not-json").expect("write bad json");
    assert!(sync_project_in(&home, &proj.to_string_lossy(), true).is_err());

    // Fail-closed: non-UTF-8 `.agents/plugins.json`.
    fs::write(agents_dir.join("plugins.json"), [0xff, 0xfe]).expect("write bad utf8");
    assert!(sync_project_in(&home, &proj.to_string_lossy(), false).is_err());
    fs::remove_file(agents_dir.join("plugins.json")).expect("rm bad plugins.json");

    // Fail-closed: non-UTF-8 `AGENTS.md` and `CLAUDE.md`.
    fs::write(proj.join("AGENTS.md"), [0xff, 0xfe]).expect("write bad AGENTS.md");
    assert!(sync_project_in(&home, &proj.to_string_lossy(), false).is_err());
    fs::remove_file(proj.join("AGENTS.md")).expect("rm bad AGENTS.md");

    fs::write(proj.join("CLAUDE.md"), [0xff, 0xfe]).expect("write bad CLAUDE.md");
    assert!(sync_project_in(&home, &proj.to_string_lossy(), true).is_err());
    fs::remove_file(proj.join("CLAUDE.md")).expect("rm bad CLAUDE.md");

    // Seed a legacy agent playbook file under isolated plugin dir to verify pruning + up-to-date=false.
    let iso_dir = isolated_plugin_dir(&fs::canonicalize(&home).expect("canon home"));
    let legacy_rel = LEGACY_AGENT_PLAYBOOK_PATHS[0];
    let mut legacy_path = iso_dir.clone();
    for seg in legacy_rel.split('/') {
        legacy_path.push(seg);
    }
    fs::create_dir_all(legacy_path.parent().expect("parent")).expect("mkdir legacy");
    fs::write(&legacy_path, b"# legacy").expect("write legacy");
    assert!(!is_plugin_bundle_up_to_date(
        &fs::canonicalize(&home).expect("canon home"),
        &iso_dir,
        None
    ));

    // Sync writes bundle + project scaffold + prunes legacy file.
    let sync1 = sync_project_in(&home, &proj.to_string_lossy(), true).expect("sync1");
    assert!(sync1.ok);
    assert_eq!(sync1.status.project_state, "synced");
    assert!(sync1.status.project_has_claude_md);
    assert!(!legacy_path.exists());

    // Second sync is fully idempotent (all files unchanged).
    let sync2 = sync_project_in(&home, &proj.to_string_lossy(), true).expect("sync2");
    assert!(sync2.written_files.is_empty());
    assert!(!sync2.unchanged_files.is_empty());

    // Partial/malformed CLAUDE.md marker downgrades state to `needs_update`.
    fs::write(proj.join("CLAUDE.md"), format!("{MARKER_START}\nbroken")).expect("write broken");
    let st_partial = status_in(&home, Some(&proj.to_string_lossy())).expect("status partial");
    assert_eq!(st_partial.project_state, "needs_update");

    // Global install disabled then enabled.
    let g_off = install_global_in(&home, false).expect("global off");
    assert!(g_off.disabled);
    assert!(!g_off.enabled);
    let st_g_off = status_in(&home, None).expect("status g off");
    assert!(st_g_off.global_installed);
    assert!(!st_g_off.global_enabled);
    assert!(st_g_off.global_up_to_date);

    let g_on = install_global_in(&home, true).expect("global on");
    assert!(g_on.enabled);
    assert!(!g_on.disabled);
    let st_g_on = status_in(&home, None).expect("status g on");
    assert!(st_g_on.global_installed);
    assert!(st_g_on.global_enabled);
    assert!(st_g_on.global_up_to_date);
}
