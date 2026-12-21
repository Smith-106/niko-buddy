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
            "nb-fs-scope-w3c3-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = strip_verbatim_prefix(&canon);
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

fn posix_comps(segs: &[&str]) -> Vec<NormComponent> {
    let mut out = vec![NormComponent::Root];
    for seg in segs {
        out.push(NormComponent::Normal((*seg).to_string()));
    }
    out
}

#[test]
fn posix_system_dirs_var_subdirs_and_home_roots_enforced() {
    for dir in POSIX_SYSTEM_DIRS {
        let comps = posix_comps(&[dir]);
        let path = format!("/{dir}");
        assert!(
            assert_not_os_system_dir(&comps, Path::new(&path)).is_err(),
            "expected POSIX system dir rejected: {path}"
        );
    }

    assert!(assert_not_os_system_dir(&posix_comps(&["var"]), Path::new("/var")).is_err());
    for sub in POSIX_PROTECTED_VAR_SUBDIRS {
        assert!(
            assert_not_os_system_dir(
                &posix_comps(&["var", sub]),
                Path::new(&format!("/var/{sub}"))
            )
            .is_err(),
            "expected /var/{sub} rejected"
        );
        assert!(
            assert_not_os_system_dir(
                &posix_comps(&["private", "var", sub]),
                Path::new(&format!("/private/var/{sub}"))
            )
            .is_err(),
            "expected /private/var/{sub} rejected"
        );
    }

    assert!(
        assert_not_os_system_dir(&posix_comps(&["private", "etc"]), Path::new("/private/etc"))
            .is_err()
    );
    assert!(
        assert_not_os_system_dir(&posix_comps(&["private", "var"]), Path::new("/private/var"))
            .is_err()
    );
    assert!(
        assert_not_os_system_dir(&posix_comps(&["var", "custom"]), Path::new("/var/custom"))
            .is_ok()
    );

    // Exact /Users and /home roots rejected; nested project allowed.
    assert!(is_exact_home_or_users_root(&posix_comps(&["Users"])));
    assert!(is_exact_home_or_users_root(&posix_comps(&["home"])));
    assert!(!is_exact_home_or_users_root(&posix_comps(&[
        "Users", "alice", "novel"
    ])));
    assert!(!is_exact_home_or_users_root(&posix_comps(&[
        "home", "alice", "novel"
    ])));
}

#[test]
fn all_credential_segments_and_user_assets_blocked_names_rejected() {
    for seg in SENSITIVE_CREDENTIAL_SEGMENTS {
        let comps = posix_comps(&["home", "alice", seg]);
        assert!(
            assert_not_credential_dir(&comps, Path::new(&format!("/home/alice/{seg}"))).is_err(),
            "expected credential segment rejected: {seg}"
        );
    }
    for sub in ["gh", "gcloud", "op"] {
        let comps = posix_comps(&["home", "alice", ".config", sub]);
        assert!(
            assert_not_credential_dir(&comps, Path::new(&format!("/home/alice/.config/{sub}")))
                .is_err(),
            "expected .config/{sub} rejected"
        );
    }
    assert!(assert_not_credential_dir(
        &posix_comps(&["home", "alice", ".config", "niko"]),
        Path::new("/home/alice/.config/niko")
    )
    .is_ok());

    let tmp = TempDir::new("ua-blocked");
    let ua = tmp.path().join("assets");
    fs::create_dir_all(&ua).expect("mkdir ua");
    let cfg = ScopeConfig {
        user_assets_root: Some(ua.clone()),
        ..Default::default()
    };
    for name in USER_ASSETS_BLOCKED_NAMES {
        assert!(
            check(&ua.join(name), Access::Read, &cfg).is_err(),
            "expected blocked read: {name}"
        );
        assert!(
            check(&ua.join("nested").join(name), Access::Write, &cfg).is_err(),
            "expected blocked nested write: {name}"
        );
    }
    assert!(check(&ua.join("cover.png"), Access::Write, &cfg).is_ok());
}

#[test]
fn deny_roots_override_all_grants_and_unresolvable_fails_closed() {
    let tmp = TempDir::new("deny-prec");
    let deny = tmp.path().join("deny");
    let file = deny.join("secret.md");
    let ok_proj = tmp.path().join("proj");
    fs::create_dir_all(&deny).expect("mkdir deny");
    fs::create_dir_all(&ok_proj).expect("mkdir proj");
    fs::write(&file, "secret").expect("write secret");

    let cfg = ScopeConfig {
        project_roots: vec![tmp.path().to_path_buf()],
        grants: vec![
            Grant::OpenFile(file.clone()),
            Grant::SaveFile(file.clone()),
            Grant::DirSubtree(deny.clone()),
        ],
        deny_roots: vec![PathBuf::from(""), deny.clone()],
        ..Default::default()
    };
    assert!(check(&file, Access::Read, &cfg).is_err());
    assert!(check(&file, Access::Write, &cfg).is_err());
    assert!(check(&ok_proj.join("ok.md"), Access::Write, &cfg).is_ok());

    // Unresolvable deny_root fails closed in assert_safe_workspace_root_candidate as well.
    let bad_dirs = AppDirs {
        app_data_dir: Some(PathBuf::from("relative/bad-deny")),
        ..Default::default()
    };
    with_test_scope_override(true, Some(bad_dirs), || {
        assert!(assert_safe_workspace_root_candidate(&ok_proj).is_err());
        assert!(assert_path(&ok_proj.join("a.md"), Access::Read).is_err());
    });
}

#[test]
fn fs_scope_path_curdir_deep_missing_and_platform_normalization() {
    let tmp = TempDir::new("path-norm");
    let proj = tmp.path().join("proj");
    fs::create_dir_all(&proj).expect("mkdir proj");

    // CurDir skipped & deep missing tail reconstructed cleanly.
    let with_cur_and_missing = proj.join(".").join("m1").join("m2").join("m3.md");
    let (resolved, comps) =
        resolve_path_and_components(&with_cur_and_missing).expect("resolve cur+missing");
    assert!(resolved.ends_with(Path::new("m1").join("m2").join("m3.md")));
    assert!(has_normal_component(&comps));

    #[cfg(not(windows))]
    {
        let c1 = normalize_components(Path::new("/tmp/./CaseSensitive/File:1.md.")).expect("unix");
        let c2 = normalize_components(Path::new("/tmp/casesensitive/File:1.md.")).expect("unix2");
        assert_ne!(c1, c2);
        assert_eq!(
            c1,
            vec![
                NormComponent::Root,
                NormComponent::Normal("tmp".to_string()),
                NormComponent::Normal("CaseSensitive".to_string()),
                NormComponent::Normal("File:1.md.".to_string()),
            ]
        );
        assert_eq!(
            resolve_path_and_components(Path::new("/")).expect("root").1,
            vec![NormComponent::Root]
        );
    }

    #[cfg(windows)]
    {
        let c1 = normalize_components(Path::new(r"C:\Tmp\.\Mixed\Note.MD")).expect("win");
        let c2 = normalize_components(Path::new(r"c:\tmp\mixed\note.md")).expect("win2");
        assert_eq!(c1, c2);
        assert!(normalize_components(Path::new(r"C:\tmp\ads:stream")).is_err());
        assert!(normalize_components(Path::new(r"\\.\pipe\demo")).is_err());
        assert!(validate_raw_path(Path::new(r"\\?\relative\path")).is_err());
    }
}

#[cfg(unix)]
#[test]
fn fs_scope_unix_symlinks_dangling_enotdir_and_unreadable_dir() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let tmp = TempDir::new("unix-sym");
    let proj = tmp.path().join("proj");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&proj).expect("mkdir proj");
    fs::create_dir_all(&outside).expect("mkdir outside");

    let file = proj.join("file.md");
    fs::write(&file, "x").expect("write file");
    let file_link = proj.join("link.md");
    symlink(&file, &file_link).expect("symlink file");
    let dir_link = proj.join("link_dir");
    symlink(&outside, &dir_link).expect("symlink dir");
    let dangling = proj.join("dangling");
    symlink(proj.join("missing-target"), &dangling).expect("symlink dangling");

    // Existing, nested missing, and dangling symlinks all return SymlinkOrReparse.
    for p in [
        file_link.clone(),
        dir_link.clone(),
        dir_link.join("a").join("b.md"),
        dangling.clone(),
        dangling.join("nested.md"),
    ] {
        assert_eq!(
            resolve_path_and_components(&p),
            Err(ResolvePathError::SymlinkOrReparse),
            "path={}",
            p.display()
        );
    }

    // Regular file as parent with multiple missing segments hits ENOTDIR path.
    assert_eq!(
        resolve_path_and_components(&file.join("a").join("b.md")),
        Err(ResolvePathError::Invalid)
    );

    // Unreadable directory triggers non-NotFound inspect error (skip when running as root).
    let locked = tmp.path().join("locked_dir");
    fs::create_dir_all(locked.join("inner")).expect("mkdir inner");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if fs::read_dir(&locked).is_err() {
        assert_eq!(
            resolve_path_and_components(&locked.join("inner").join("x.md")),
            Err(ResolvePathError::Invalid)
        );
        assert!(validate_project_root_with_app_dirs(&locked.join("inner"), None).is_err());
    }
    let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o755));

    // register_project_root rejects empty, relative, and root paths.
    let _serial = crate::tauri_test_harness::global_test_serial();
    assert!(register_project_root(Path::new("")).is_err());
    assert!(register_project_root(Path::new("relative/proj")).is_err());
    assert!(register_project_root(Path::new("/")).is_err());

    // OpenFile grant allows Read only; SaveFile grant allows exact file only.
    let open_only = tmp.path().join("open_only.md");
    let save_only = tmp.path().join("save_only.md");
    let sibling = tmp.path().join("sibling.md");
    fs::write(&open_only, "r").expect("write open_only");
    fs::write(&save_only, "rw").expect("write save_only");
    fs::write(&sibling, "no").expect("write sibling");
    let cfg = ScopeConfig {
        grants: vec![
            Grant::OpenFile(open_only.clone()),
            Grant::SaveFile(save_only.clone()),
        ],
        ..Default::default()
    };
    assert!(check(&open_only, Access::Read, &cfg).is_ok());
    assert!(check(&open_only, Access::Write, &cfg).is_err());
    assert!(check(&save_only, Access::Read, &cfg).is_ok());
    assert!(check(&save_only, Access::Write, &cfg).is_ok());
    assert!(check(&sibling, Access::Read, &cfg).is_err());
}

#[tokio::test]
async fn assert_path_rejects_read_and_write_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let tmp = TempDir::new("locked");
    let file = tmp.path().join("a.md");
    assert!(assert_path(&file, Access::Read).is_err());
    assert!(assert_path(&file, Access::Write).is_err());
}

#[test]
fn w3c4_snapshot_dir_subtree_unresolved_ua_grant_dedup_and_validate_root() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDir::new("w3c4-snap");
    let granted_dir = tmp.path().join("granted");
    let nested = granted_dir.join("sub/chapter.md");
    let sibling = tmp.path().join("other/secret.md");
    fs::create_dir_all(nested.parent().unwrap()).expect("mkdir nested");
    fs::create_dir_all(sibling.parent().unwrap()).expect("mkdir sibling");
    fs::write(&nested, "ok").expect("write nested");
    fs::write(&sibling, "no").expect("write sibling");

    let (_, dir_comps) = resolve_path_and_components(&granted_dir).expect("resolve dir");
    let snap = ResolvedScopeSnapshot {
        grants: vec![ResolvedGrant::DirSubtree(dir_comps)],
        user_assets: Some(ResolvedUserAssets {
            raw: PathBuf::from("relative/unresolvable-assets"),
            comps: None,
            resolved_existing: false,
        }),
        ..Default::default()
    };
    assert!(check_with_snapshot(&granted_dir, Access::Read, &snap).is_ok());
    assert!(check_with_snapshot(&nested, Access::Write, &snap).is_ok());
    assert!(check_with_snapshot(&sibling, Access::Read, &snap).is_err());

    // Grant dedup & direct validate_project_root call.
    assert!(grant_open_file(&nested).is_ok());
    assert!(grant_open_file(&nested).is_ok());
    assert!(grant_dir_subtree(&granted_dir).is_ok());
    assert!(grant_dir_subtree(&granted_dir).is_ok());
    assert!(validate_project_root(tmp.path()).is_ok());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct PermRestore(Vec<(PathBuf, u32)>);
        impl Drop for PermRestore {
            fn drop(&mut self) {
                for (path, mode) in self.0.drain(..).rev() {
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode));
                }
            }
        }

        let locked = tmp.path().join("locked_grant");
        let target = locked.join("note.md");
        fs::create_dir_all(&locked).expect("mkdir locked");
        fs::write(&target, "secret").expect("write target");
        let _restore = PermRestore(vec![(locked.clone(), 0o755)]);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        if fs::metadata(&target).is_err() {
            assert!(normalize_grant_target(&target, GrantTargetKind::File).is_err());
        }
    }
}
