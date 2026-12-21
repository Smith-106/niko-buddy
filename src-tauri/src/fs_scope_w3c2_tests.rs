// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::fs;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-scope-w3c2-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn create_dir_link(link: &Path, target: &Path) -> bool {
    #[cfg(windows)]
    {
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
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
}

#[test]
fn fs_scope_path_covers_raw_validation_and_component_normalization() {
    assert!(validate_raw_path(Path::new("")).is_err());
    assert!(validate_raw_path(Path::new("   ")).is_err());
    assert!(validate_raw_path(Path::new("relative/file.md")).is_err());
    assert!(validate_raw_path(Path::new("/a\0b")).is_err());
    assert!(validate_raw_path(Path::new("/a\tb")).is_err());
    assert!(validate_raw_path(Path::new("/a/../b")).is_err());
    assert!(validate_raw_path(Path::new("/a\\..\\b")).is_err());

    #[cfg(windows)]
    {
        assert!(validate_raw_path(Path::new(r"\\?\relative\file.md")).is_err());
        let cleaned = validate_raw_path(Path::new(r"\\?\C:\Temp\note.md\.")).expect("strip dot");
        assert_eq!(cleaned, PathBuf::from(r"C:\Temp\note.md"));
        assert!(normalize_components(Path::new(r"\\.\pipe\test")).is_err());
        assert!(normalize_components(Path::new(r"C:\tmp\file.md:stream")).is_err());
        let comps = normalize_components(Path::new(r"C:\Users\.\Alice\Book.md")).expect("norm");
        assert_eq!(
            comps,
            vec![
                NormComponent::Prefix("c:".to_string()),
                NormComponent::Root,
                NormComponent::Normal("users".to_string()),
                NormComponent::Normal("alice".to_string()),
                NormComponent::Normal("book.md".to_string()),
            ]
        );
    }

    #[cfg(unix)]
    {
        let cleaned = validate_raw_path(Path::new("/tmp/note.md/.")).expect("strip trailing dot");
        assert_eq!(cleaned, PathBuf::from("/tmp/note.md"));
        let comps = normalize_components(Path::new("/tmp/./MixedCase/Note.MD")).expect("norm");
        assert_eq!(
            comps,
            vec![
                NormComponent::Root,
                NormComponent::Normal("tmp".to_string()),
                NormComponent::Normal("MixedCase".to_string()),
                NormComponent::Normal("Note.MD".to_string()),
            ]
        );
    }

    assert!(normalize_components(Path::new("/a/../b")).is_err());
    assert!(!has_normal_component(&[NormComponent::Root]));
    assert!(!has_normal_component(&[
        NormComponent::Root,
        NormComponent::Normal(String::new())
    ]));
    assert!(has_normal_component(&[
        NormComponent::Root,
        NormComponent::Normal("dir".to_string())
    ]));

    let root = [NormComponent::Root, NormComponent::Normal("a".to_string())];
    assert!(!is_components_prefix(&[], &root));
    assert!(!is_components_prefix(&root, &[NormComponent::Root]));
    assert!(is_components_prefix(&root, &root));
    assert!(is_components_prefix(
        &root,
        &[
            NormComponent::Root,
            NormComponent::Normal("a".to_string()),
            NormComponent::Normal("b".to_string()),
        ]
    ));
}

#[test]
fn fs_scope_path_resolves_existing_nested_missing_symlinks_and_errors() {
    let tmp = TempDir::new("path-resolve");
    let proj = tmp.path().join("proj");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&proj).expect("mkdir proj");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let existing = proj.join("chapter.md");
    fs::write(&existing, "hello").expect("write chapter");

    // Existing file canonicalizes cleanly.
    let (resolved_existing, comps_existing) =
        resolve_path_and_components(&existing).expect("resolve existing");
    let canon_existing = strip_verbatim_prefix(&fs::canonicalize(&existing).expect("canon"));
    assert_eq!(resolved_existing, canon_existing);
    assert!(has_normal_component(&comps_existing));

    // Missing nested suffix under existing dir reconstructs cleanly.
    let missing_nested = proj.join("a").join("b").join("c.md");
    let (resolved_missing, comps_missing) =
        resolve_path_and_components(&missing_nested).expect("resolve missing");
    assert!(resolved_missing.ends_with(Path::new("a").join("b").join("c.md")));
    assert!(comps_missing.len() > comps_existing.len());

    // Invalid paths return Invalid.
    assert_eq!(
        resolve_path_and_components(Path::new("")),
        Err(ResolvePathError::Invalid)
    );
    assert_eq!(
        resolve_path_and_components(Path::new("relative/x.md")),
        Err(ResolvePathError::Invalid)
    );

    // Symlink/junction targets and ancestors return SymlinkOrReparse.
    let link_dir = proj.join("linked");
    assert!(create_dir_link(&link_dir, &outside));
    assert_eq!(
        resolve_path_and_components(&link_dir),
        Err(ResolvePathError::SymlinkOrReparse)
    );
    assert_eq!(
        resolve_path_and_components(&link_dir.join("new").join("file.md")),
        Err(ResolvePathError::SymlinkOrReparse)
    );

    #[cfg(unix)]
    {
        // Regular file used as parent triggers ENOTDIR during ancestor chain inspection.
        let under_file = existing.join("child").join("leaf.md");
        assert_eq!(
            resolve_path_and_components(&under_file),
            Err(ResolvePathError::Invalid)
        );
        // Root path itself resolves cleanly without normal components.
        let (_, root_comps) = resolve_path_and_components(Path::new("/")).expect("resolve /");
        assert!(!has_normal_component(&root_comps));
    }

    #[cfg(windows)]
    {
        // Invalid segment name triggers non-NotFound I/O error -> Invalid.
        let bad_seg = proj.join("bad<seg>").join("leaf.md");
        assert_eq!(
            resolve_path_and_components(&bad_seg),
            Err(ResolvePathError::Invalid)
        );
    }
}

#[test]
fn fs_scope_format_denied_and_snapshot_branches_cover_all_arms() {
    let tmp = TempDir::new("snap-arms");
    let proj = tmp.path().join("proj");
    let assets = tmp.path().join("assets");
    let ro_exec = tmp.path().join("exec");
    let ro_res = tmp.path().join("res");
    let deny = tmp.path().join("deny");
    let outside = tmp.path().join("outside");
    for d in [&proj, &assets, &ro_exec, &ro_res, &deny, &outside] {
        fs::create_dir_all(d).expect("mkdir");
    }

    let link_dir = proj.join("escape_link");
    assert!(create_dir_link(&link_dir, &outside));

    // format_resolve_denied both arms via check() and check_with_snapshot().
    let cfg = ScopeConfig {
        project_roots: vec![proj.clone()],
        user_assets_root: Some(assets.clone()),
        readonly_roots: vec![ro_exec.clone(), ro_res.clone()],
        deny_roots: vec![deny.clone()],
        ..Default::default()
    };
    let invalid_err = check(Path::new("rel/bad.md"), Access::Read, &cfg).unwrap_err();
    assert!(
        invalid_err.starts_with("FS_SCOPE_DENIED: "),
        "{invalid_err}"
    );
    let symlink_err = check(&link_dir.join("x.md"), Access::Read, &cfg).unwrap_err();
    assert!(
        symlink_err.contains("symlink or reparse point"),
        "{symlink_err}"
    );

    // Build snapshot with include_temp_dir=true AND false, existing user_assets, readonly_roots.
    let dirs = AppDirs {
        app_data_dir: Some(deny.clone()),
        app_config_dir: Some(PathBuf::from("")),
        executable_dir: Some(ro_exec.clone()),
        resource_dir: Some(ro_res.clone()),
        user_assets_root: Some(assets.clone()),
        ..Default::default()
    };
    let state = ScopeState {
        project_roots: vec![normalize_scope_entry(&proj).expect("proj comps")],
        grants: vec![],
    };
    let snap_with_tmp = build_scope_snapshot(&dirs, &state, true);
    let snap_no_tmp = build_scope_snapshot(&dirs, &state, false);
    assert!(snap_with_tmp.project_roots.len() >= snap_no_tmp.project_roots.len());
    assert!(snap_no_tmp
        .user_assets
        .as_ref()
        .is_some_and(|ua| ua.resolved_existing));

    assert!(check_with_snapshot(Path::new("rel/bad.md"), Access::Read, &snap_no_tmp).is_err());
    let snap_sym_err =
        check_with_snapshot(&link_dir.join("x.md"), Access::Write, &snap_no_tmp).unwrap_err();
    assert!(
        snap_sym_err.contains("symlink or reparse point"),
        "{snap_sym_err}"
    );
    assert!(check_with_snapshot(&assets.join("cover.png"), Access::Write, &snap_no_tmp).is_ok());
    assert!(
        check_with_snapshot(&assets.join("app-state.json"), Access::Read, &snap_no_tmp).is_err()
    );
    assert!(check_with_snapshot(&ro_exec.join("tool.bin"), Access::Read, &snap_no_tmp).is_ok());
    assert!(check_with_snapshot(&ro_res.join("data.bin"), Access::Read, &snap_no_tmp).is_ok());
    assert!(check_with_snapshot(&ro_exec.join("tool.bin"), Access::Write, &snap_no_tmp).is_err());
    assert!(check_with_snapshot(&deny.join("secret.db"), Access::Read, &snap_no_tmp).is_err());

    // resolve_user_assets on existing directory returns resolved_existing: true.
    let resolved_ua = resolve_user_assets(&assets).expect("ua");
    assert!(resolved_ua.resolved_existing);
    assert!(resolve_user_assets(Path::new("")).is_none());

    // current_global_snapshot hits cached read path on second call.
    let _serial = crate::tauri_test_harness::global_test_serial();
    let s1 = current_global_snapshot();
    let s2 = current_global_snapshot();
    assert!(Arc::ptr_eq(&s1, &s2));
}

#[test]
fn fs_scope_grant_targets_dedup_and_workspace_conflicts() {
    let tmp = TempDir::new("grants-ws");
    let proj = tmp.path().join("proj");
    let deny = tmp.path().join("deny");
    let file = proj.join("note.md");
    let outside = tmp.path().join("outside");
    for d in [&proj, &deny, &outside] {
        fs::create_dir_all(d).expect("mkdir");
    }
    fs::write(&file, "content").expect("write");
    let link_dir = tmp.path().join("link_dir");
    assert!(create_dir_link(&link_dir, &outside));

    // normalize_grant_target covers invalid, root, symlink, mismatch, valid existing, missing.
    assert!(normalize_grant_target(Path::new("rel/file.md"), GrantTargetKind::File).is_err());
    assert!(normalize_grant_target(&link_dir, GrantTargetKind::Dir).is_err());
    assert!(normalize_grant_target(&proj, GrantTargetKind::File).is_err());
    assert!(normalize_grant_target(&file, GrantTargetKind::Dir).is_err());
    assert!(normalize_grant_target(&file, GrantTargetKind::File).is_ok());
    assert!(normalize_grant_target(&proj, GrantTargetKind::Dir).is_ok());
    assert!(normalize_grant_target(&proj.join("missing.md"), GrantTargetKind::File).is_ok());
    let fs_root = if cfg!(windows) { r"C:\" } else { "/" };
    assert!(normalize_grant_target(Path::new(fs_root), GrantTargetKind::Dir).is_err());

    // push_unique_grant deduplicates matching variants and preserves distinct kinds.
    let comps = normalize_scope_entry(&file).expect("file comps");
    let mut grants = Vec::new();
    assert!(push_unique_grant(
        &mut grants,
        ResolvedGrant::OpenFile(comps.clone())
    ));
    assert!(!push_unique_grant(
        &mut grants,
        ResolvedGrant::OpenFile(comps.clone())
    ));
    assert!(push_unique_grant(
        &mut grants,
        ResolvedGrant::SaveFile(comps.clone())
    ));
    assert!(!push_unique_grant(
        &mut grants,
        ResolvedGrant::SaveFile(comps.clone())
    ));
    assert!(push_unique_grant(
        &mut grants,
        ResolvedGrant::DirSubtree(comps.clone())
    ));
    assert!(!push_unique_grant(
        &mut grants,
        ResolvedGrant::DirSubtree(comps)
    ));
    assert_eq!(grants.len(), 3);

    // validate_project_root_with_app_dirs covers missing ancestors and cur dir.
    assert!(validate_project_root_with_app_dirs(&proj.join("a").join("b").join("c"), None).is_ok());
    assert!(validate_project_root_with_app_dirs(&proj.join(".").join("sub"), None).is_ok());
    assert!(validate_project_root_with_app_dirs(&proj.join("..").join("other"), None).is_err());
    assert!(validate_project_root_with_app_dirs(&file, None).is_err());
    assert!(validate_project_root_with_app_dirs(&link_dir, None).is_err());

    // assert_not_os_system_dir extra /private edge cases.
    let private_var_other = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("folders".to_string()),
    ];
    assert!(
        assert_not_os_system_dir(&private_var_other, Path::new("/private/var/folders")).is_ok()
    );
    let private_root_only = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
    ];
    assert!(assert_not_os_system_dir(&private_root_only, Path::new("/private")).is_err());

    // assert_safe_workspace_root_candidate checks parent/child conflict with deny_roots and blocked names.
    let override_dirs = AppDirs {
        app_data_dir: Some(deny.clone()),
        ..Default::default()
    };
    with_test_scope_override(true, Some(override_dirs), || {
        // deny_root is parent of candidate
        assert!(assert_safe_workspace_root_candidate(&deny.join("child")).is_err());
        // candidate is parent of deny_root
        assert!(assert_safe_workspace_root_candidate(tmp.path()).is_err());
        // blocked truth filename
        assert!(
            assert_safe_workspace_root_candidate(&proj.join("trusted-workspaces.json")).is_err()
        );
        // valid candidate
        assert!(assert_safe_workspace_root_candidate(&proj).is_ok());
    });

    // home_dir_candidates returns a Vec without panicking.
    let _homes = home_dir_candidates();

    // register_project_root handles valid, duplicate, and denied roots.
    let _serial = crate::tauri_test_harness::global_test_serial();
    assert!(register_project_root(Path::new(fs_root)).is_err());
    assert!(register_project_root(&proj).is_ok());
    assert!(register_project_root(&proj).is_ok());
}
