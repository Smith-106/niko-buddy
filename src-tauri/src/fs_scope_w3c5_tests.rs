// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::fs;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-scope-w3c5-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        Self {
            path: strip_verbatim_prefix(&canon),
        }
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

struct SnapshotRestore {
    prev: Option<Arc<ResolvedScopeSnapshot>>,
}

impl SnapshotRestore {
    fn take() -> Self {
        let prev = rwlock_write_recover(&SCOPE_SNAPSHOT).take();
        Self { prev }
    }
}

impl Drop for SnapshotRestore {
    fn drop(&mut self) {
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = self.prev.take();
    }
}

#[test]
fn w3c5_snapshot_refresh_deny_roots_and_user_assets_root_edge_cases() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _restore = SnapshotRestore::take();
    let tmp = TempDir::new("snap");
    let ua_dir = tmp.path().join("user-assets");
    let deny_dir = tmp.path().join("denied");
    let ok_dir = tmp.path().join("ok");
    fs::create_dir_all(&ua_dir).expect("mkdir ua");
    fs::create_dir_all(&deny_dir).expect("mkdir deny");
    fs::create_dir_all(&ok_dir).expect("mkdir ok");

    // 1) `resolve_user_assets` on bare root (`!has_normal_component`, L409-411).
    #[cfg(unix)]
    let root_path = Path::new("/");
    #[cfg(windows)]
    let root_path = Path::new("C:\\");
    let ua_root = resolve_user_assets(root_path).expect("non-empty root returns Some");
    assert!(!ua_root.resolved_existing);

    // 2) `SCOPE_SNAPSHOT == None` triggers rebuild in `current_global_snapshot` (L497-498).
    let _rebuilt = current_global_snapshot();

    // 3) `user_assets.resolved_existing == false` on now-existing dir triggers refresh (L516-524).
    {
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = Some(Arc::new(ResolvedScopeSnapshot {
            user_assets: Some(ResolvedUserAssets {
                raw: ua_dir.clone(),
                comps: None,
                resolved_existing: false,
            }),
            ..Default::default()
        }));
    }
    let _refreshed = current_effective_snapshot();

    // 4) `ResolvedDenyRoot::Resolved` conflicts with candidate (L1116).
    let deny_comps = normalize_components(&deny_dir).expect("normalize deny_dir");
    {
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = Some(Arc::new(ResolvedScopeSnapshot {
            deny_roots: vec![ResolvedDenyRoot::Resolved {
                raw: deny_dir.clone(),
                comps: deny_comps,
            }],
            ..Default::default()
        }));
    }
    let err_resolved = assert_safe_workspace_root_candidate(&deny_dir)
        .expect_err("resolved deny root must reject candidate");
    assert!(
        err_resolved.contains("conflicts with protected"),
        "{err_resolved}"
    );

    // 5) `ResolvedDenyRoot::Unresolvable` fails closed (L1124).
    {
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = Some(Arc::new(ResolvedScopeSnapshot {
            deny_roots: vec![ResolvedDenyRoot::Unresolvable(PathBuf::from("/bad-deny"))],
            ..Default::default()
        }));
    }
    let err_unresolvable = assert_safe_workspace_root_candidate(&ok_dir)
        .expect_err("unresolvable deny root must fail closed");
    assert!(
        err_unresolvable.contains("failed to normalize protected"),
        "{err_unresolvable}"
    );
}

#[test]
fn w3c5_credential_system_dir_grants_and_curdir_edges() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("policy");
    let proj = tmp.path().join("proj");
    fs::create_dir_all(&proj).expect("mkdir proj");
    let file = proj.join("ch.md");
    fs::write(&file, b"text").expect("write file");

    // `.config` alone and `.config/other` are allowed (L830).
    let cfg_only = vec![
        NormComponent::Root,
        NormComponent::Normal("home".into()),
        NormComponent::Normal("alice".into()),
        NormComponent::Normal(".config".into()),
    ];
    assert!(assert_not_credential_dir(&cfg_only, Path::new("/home/alice/.config")).is_ok());
    let mut cfg_other = cfg_only;
    cfg_other.push(NormComponent::Normal("other".into()));
    assert!(assert_not_credential_dir(&cfg_other, Path::new("/home/alice/.config/other")).is_ok());

    // `assert_not_os_system_dir` non-matching branches (L848, L925, L929).
    let win_ok = vec![
        NormComponent::Prefix("c:".into()),
        NormComponent::Root,
        NormComponent::Normal("projects".into()),
    ];
    assert!(assert_not_os_system_dir(&win_ok, Path::new("C:\\projects")).is_ok());

    let priv_root_tail = vec![
        NormComponent::Root,
        NormComponent::Normal("private".into()),
        NormComponent::Root,
    ];
    assert!(assert_not_os_system_dir(&priv_root_tail, Path::new("/private/")).is_ok());

    let priv_var_custom = vec![
        NormComponent::Root,
        NormComponent::Normal("private".into()),
        NormComponent::Normal("var".into()),
        NormComponent::Normal("custom".into()),
    ];
    assert!(assert_not_os_system_dir(&priv_var_custom, Path::new("/private/var/custom")).is_ok());

    let priv_other = vec![
        NormComponent::Root,
        NormComponent::Normal("private".into()),
        NormComponent::Normal("other".into()),
    ];
    assert!(assert_not_os_system_dir(&priv_other, Path::new("/private/other")).is_ok());

    // Grant type mismatch rejects dir-as-file and file-as-dir (L685, L686).
    assert!(grant_open_file(&proj).is_err());
    assert!(grant_save_file(&proj).is_err());
    assert!(grant_dir_subtree(&file).is_err());

    // `CurDir` component inside project root path (L1025).
    assert!(validate_project_root_with_app_dirs(&tmp.path().join(".").join("proj"), None).is_ok());
}

#[cfg(unix)]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct PermRestore {
        entries: Vec<(PathBuf, u32)>,
    }

    impl Drop for PermRestore {
        fn drop(&mut self) {
            for (path, mode) in self.entries.iter().rev() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(*mode));
            }
        }
    }

    #[test]
    fn w3c5_unix_enametoolong_enotdir_and_symlinks_rejected_even_as_root() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempDir::new("unix-err");
        let real_dir = tmp.path().join("real");
        let nested_target = tmp.path().join("outside");
        fs::create_dir_all(&real_dir).expect("mkdir real");
        fs::create_dir_all(&nested_target).expect("mkdir outside");

        let plain_file = tmp.path().join("plain.txt");
        fs::write(&plain_file, b"x").expect("write plain");
        let under_file = plain_file.join("child");

        // ENAMETOOLONG hits L1059 in `validate_project_root_with_app_dirs` even as root.
        let too_long = tmp.path().join("a".repeat(300));
        let err_long = validate_project_root_with_app_dirs(&too_long, None)
            .expect_err("ENAMETOOLONG must be rejected");
        assert!(
            err_long.contains("FS_SCOPE_DENIED") || err_long.contains("failed to inspect"),
            "{err_long}"
        );

        // ENOTDIR under plain file fails across all entrypoints.
        assert!(validate_project_root_with_app_dirs(&under_file, None).is_err());
        assert!(assert_safe_workspace_root_candidate(&under_file).is_err());
        assert!(grant_open_file(&under_file).is_err());
        assert!(grant_dir_subtree(&under_file).is_err());
        assert!(normalize_grant_target(&under_file, GrantTargetKind::File).is_err());
        assert!(check(
            &under_file,
            Access::Read,
            &ScopeConfig {
                project_roots: vec![tmp.path().to_path_buf()],
                ..Default::default()
            }
        )
        .is_err());

        // Symlinks (dir, file, dangling, nested inside project root, user_assets_root).
        let sym_dir = tmp.path().join("sym_dir");
        symlink(&real_dir, &sym_dir).expect("symlink dir");
        let sym_file = tmp.path().join("sym_file");
        symlink(&plain_file, &sym_file).expect("symlink file");
        let dangling = tmp.path().join("dangling");
        symlink(tmp.path().join("nonexistent"), &dangling).expect("dangling");
        let nested_sym = real_dir.join("escape");
        symlink(&nested_target, &nested_sym).expect("nested symlink");

        assert!(validate_project_root_with_app_dirs(&sym_dir, None).is_err());
        assert!(validate_project_root_with_app_dirs(&sym_file, None).is_err());
        assert!(validate_project_root_with_app_dirs(&dangling, None).is_err());
        assert!(assert_safe_workspace_root_candidate(&sym_dir).is_err());
        assert!(normalize_grant_target(&sym_file, GrantTargetKind::File).is_err());
        assert!(normalize_grant_target(&sym_dir, GrantTargetKind::Dir).is_err());
        assert!(resolve_user_assets(&sym_dir).is_some());

        let snap = ResolvedScopeSnapshot {
            project_roots: vec![normalize_components(&real_dir).expect("norm real_dir")],
            ..Default::default()
        };
        assert!(check_with_snapshot(&nested_sym.join("secret.md"), Access::Read, &snap).is_err());

        // Probed chmod 0o000 (skips cleanly if running as root).
        let locked = tmp.path().join("locked");
        fs::create_dir_all(&locked).expect("mkdir locked");
        let inner = locked.join("proj");
        fs::create_dir_all(&inner).expect("mkdir inner");
        let orig_mode = fs::metadata(&locked).expect("meta").permissions().mode();
        let _restore = PermRestore {
            entries: vec![(locked.clone(), orig_mode)],
        };
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        if fs::symlink_metadata(&inner).is_err() {
            let err = validate_project_root_with_app_dirs(&inner, None)
                .expect_err("uninspectable dir must fail closed");
            assert!(
                err.contains("FS_SCOPE_DENIED") || err.contains("Permission denied"),
                "{err}"
            );
        }
    }
}
