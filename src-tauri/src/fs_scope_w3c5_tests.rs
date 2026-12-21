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
    fn capture() -> Self {
        let prev = rwlock_read_recover(&SCOPE_SNAPSHOT).clone();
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
    let _restore = SnapshotRestore::capture();
    let base = (*current_global_snapshot()).clone();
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

    // 4) `ResolvedDenyRoot::Resolved` conflicts with candidate (L1116).
    // Test against a local snapshot so global `SCOPE_SNAPSHOT` never exposes temporary
    // `deny_roots` or `Unresolvable` entries to concurrent tests.
    let deny_comps = normalize_components(&deny_dir).expect("normalize deny_dir");
    let mut resolved_snap = base.clone();
    resolved_snap.deny_roots = vec![ResolvedDenyRoot::Resolved {
        raw: deny_dir.clone(),
        comps: deny_comps,
    }];
    let err_resolved =
        assert_safe_workspace_root_candidate_with_snapshot(&deny_dir, &resolved_snap)
            .expect_err("resolved deny root must reject candidate");
    assert!(
        err_resolved.contains("conflicts with protected"),
        "{err_resolved}"
    );

    // 5) `ResolvedDenyRoot::Unresolvable` fails closed (L1124).
    let mut unresolvable_snap = base.clone();
    unresolvable_snap.deny_roots = vec![ResolvedDenyRoot::Unresolvable(PathBuf::from("/bad-deny"))];
    let err_unresolvable =
        assert_safe_workspace_root_candidate_with_snapshot(&ok_dir, &unresolvable_snap)
            .expect_err("unresolvable deny root must fail closed");
    assert!(
        err_unresolvable.contains("failed to normalize protected"),
        "{err_unresolvable}"
    );

    // 3) `user_assets.resolved_existing == false` on now-existing dir triggers refresh (L516-524).
    {
        let mut custom = base.clone();
        custom.user_assets = Some(ResolvedUserAssets {
            raw: ua_dir.clone(),
            comps: None,
            resolved_existing: false,
        });
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = Some(Arc::new(custom));
    }
    let _refreshed = current_effective_snapshot();

    // 2) `SCOPE_SNAPSHOT == None` triggers rebuild in `current_global_snapshot` (L497-498).
    // Run last so concurrent snapshot rebuild cannot race with deny_roots assertions above.
    *rwlock_write_recover(&SCOPE_SNAPSHOT) = None;
    let _rebuilt = current_global_snapshot();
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

#[test]
fn w3c6_user_assets_refresh_home_candidates_system_env_and_grant_meta_err() {
    struct EnvRestore(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            for (k, v) in self.0.drain(..) {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _restore = SnapshotRestore::capture();
    let base = (*current_global_snapshot()).clone();
    let tmp = TempDir::new("w3c6");
    let proj = tmp.path().join("proj");
    fs::create_dir_all(&proj).expect("mkdir proj");

    // 1) `resolve_user_assets` with relative and missing paths (L409-411).
    let ua_rel = resolve_user_assets(Path::new("relative/assets")).expect("non-empty relative");
    assert!(!ua_rel.resolved_existing);
    assert!(ua_rel.comps.is_none());
    let ua_missing = resolve_user_assets(&tmp.path().join("missing-assets")).expect("missing");
    assert!(!ua_missing.resolved_existing);

    // 2) `current_effective_snapshot` when `user_assets.resolved_existing == false`
    //    and path is still missing or relative (L522-524).
    for raw in [PathBuf::from("relative/assets"), tmp.path().join("nope")] {
        let mut custom = base.clone();
        custom.user_assets = Some(ResolvedUserAssets {
            raw,
            comps: None,
            resolved_existing: false,
        });
        let mut slot = rwlock_write_recover(&SCOPE_SNAPSHOT);
        *slot = Some(Arc::new(custom));
        drop(slot);
        let snap = current_effective_snapshot();
        assert!(snap.user_assets.is_some());
    }

    // 3) `home_dir_candidates` with empty and unset HOME/USERPROFILE (L774/L784/L785).
    let keys = [
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "SystemRoot",
        "WINDIR",
    ];
    let _env_guard = EnvRestore(keys.iter().map(|&k| (k, std::env::var_os(k))).collect());
    std::env::set_var("HOME", "");
    std::env::set_var("USERPROFILE", "");
    std::env::remove_var("HOMEDRIVE");
    std::env::remove_var("HOMEPATH");
    assert!(home_dir_candidates().is_empty());

    // 4) `assert_not_os_system_dir` SystemRoot / WINDIR loop and non-private POSIX path (L848-859/L932).
    std::env::set_var("SystemRoot", tmp.path());
    std::env::set_var("WINDIR", "");
    let win_custom = vec![
        NormComponent::Prefix("c:".into()),
        NormComponent::Root,
        NormComponent::Normal("custom".into()),
    ];
    assert!(assert_not_os_system_dir(&win_custom, Path::new(r"C:\custom")).is_ok());
    #[cfg(windows)]
    {
        std::env::set_var("SystemRoot", r"C:\CustomSysRoot");
        let sys_hit = vec![
            NormComponent::Prefix("c:".into()),
            NormComponent::Root,
            NormComponent::Normal("customsysroot".into()),
            NormComponent::Normal("sub".into()),
        ];
        assert!(assert_not_os_system_dir(&sys_hit, Path::new(r"C:\CustomSysRoot\sub")).is_err());
    }
    let opt_proj = vec![
        NormComponent::Root,
        NormComponent::Normal("opt".into()),
        NormComponent::Normal("proj".into()),
    ];
    assert!(assert_not_os_system_dir(&opt_proj, Path::new("/opt/proj")).is_ok());

    // 5) `normalize_grant_target_with` metadata error path (L691).
    let comps = normalize_components(&proj).expect("norm proj");
    let err_meta = normalize_grant_target_with(
        &proj,
        GrantTargetKind::Dir,
        &|_| Ok((proj.clone(), comps.clone())),
        &|_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied")),
    )
    .expect_err("metadata error must fail closed");
    assert!(err_meta.contains("FS_SCOPE_DENIED"), "{err_meta}");

    // 6) `check_with_snapshot` and `check` reject empty resolved components (L266/L542) via relative/root.
    assert!(check(Path::new(""), Access::Read, &ScopeConfig::default()).is_err());
    #[cfg(unix)]
    assert!(check(Path::new("/"), Access::Read, &ScopeConfig::default()).is_err());
    #[cfg(windows)]
    assert!(validate_project_root_with_app_dirs(Path::new(r"C:\proj\bad:ads"), None).is_err());
}

#[cfg(unix)]
#[test]
fn w3c6_unix_normalize_grant_target_toctou_symlink() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("w3c6-sym");
    let real_file = tmp.path().join("real.md");
    fs::write(&real_file, b"ok").expect("write real");
    let sym_file = tmp.path().join("sym.md");
    symlink(&real_file, &sym_file).expect("symlink file");
    let comps = normalize_components(&real_file).expect("norm real");

    // L680-682: TOCTOU symlink detected by symlink_metadata after resolve_fn succeeded.
    let err = normalize_grant_target_with(
        &real_file,
        GrantTargetKind::File,
        &|_| Ok((real_file.clone(), comps.clone())),
        &|_| fs::symlink_metadata(&sym_file),
    )
    .expect_err("toctou symlink grant must be denied");
    assert!(err.contains("FS_SCOPE_DENIED"), "{err}");
}
