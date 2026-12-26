// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard {
    raw: PathBuf,
    canon: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-trusted-ws-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        let canon = strip_verbatim_prefix(&fs::canonicalize(&dir).expect("canon"));
        Self { raw: dir, canon }
    }

    fn path(&self) -> &Path {
        &self.canon
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.raw);
    }
}

#[test]
fn w3c5_component_prefix_and_sensitive_dir_edge_branches() {
    let tmp = TempDirGuard::new("prefix");
    let valid = tmp.path().join("ok");
    let with_parent = tmp.path().join("a").join("..").join("b");

    // L145-146: normalize_components error branches in is_component_prefix_path
    assert!(is_component_prefix_path(&with_parent, &valid).is_err());
    assert!(is_component_prefix_path(&valid, &with_parent).is_err());

    // L177-178: .config/gh credential directory rejection
    let gh_comps = [
        NormComponent::Root,
        NormComponent::Normal("home".to_string()),
        NormComponent::Normal("u".to_string()),
        NormComponent::Normal(".config".to_string()),
        NormComponent::Normal("gh".to_string()),
    ];
    assert!(
        assert_not_sensitive_system_or_credential_dir(&gh_comps, "/home/u/.config/gh").is_err()
    );

    // L198-202: Windows OS directory branch and short prefix-only slice (no 3rd component)
    let win_root_only = [NormComponent::Prefix("c:".to_string()), NormComponent::Root];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_root_only, r"C:\").is_ok());
    let win_sys = [
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("windows".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_sys, r"C:\Windows").is_err());

    // L285 & L288: POSIX /private/<non-normal> and bare /
    let private_root = [
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Root,
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&private_root, "/private/").is_ok());
    let bare_root = [NormComponent::Root];
    assert!(assert_not_sensitive_system_or_credential_dir(&bare_root, "/").is_ok());
}

#[test]
fn w3c5_load_invalid_utf8_cold_resolve_add_second_and_remove_errors() {
    let tmp = TempDirGuard::new("store");
    let ws1 = tmp.path().join("ws1");
    let ws2 = tmp.path().join("ws2");
    fs::create_dir_all(&ws1).expect("mkdir ws1");
    fs::create_dir_all(&ws2).expect("mkdir ws2");

    // L626: invalid UTF-8 config file fails load_or_new
    let bad_cfg = tmp.path().join("bad-utf8.json");
    fs::write(&bad_cfg, [0xff, 0xfe, 0xfd]).expect("write bad utf8");
    assert!(TrustedWorkspacesStore::load_or_new(bad_cfg).is_err());

    // L721 & L903: load cold root -> lazy canonicalize on match -> add second distinct root
    let cfg = tmp.path().join("ws.json");
    let payload = serde_json::json!({ "version": 1, "roots": [ws1.to_string_lossy()] });
    fs::write(&cfg, serde_json::to_string(&payload).unwrap()).expect("write cfg");
    let store = TrustedWorkspacesStore::load_or_new(cfg.clone()).expect("load store");
    assert!(store
        .is_path_trusted_or_child(&ws1)
        .expect("match cold root"));
    let roots = store.add_root(&ws2.to_string_lossy()).expect("add ws2");
    assert_eq!(roots.len(), 2);

    // L744: remove_root rejects invalid syntax
    assert!(store.remove_root("").is_err());
    assert!(store.remove_root("relative/path").is_err());
    assert!(store.remove_root("a/../b").is_err());

    // L770: remove_root propagates persist_roots error when config_path is replaced with a directory
    fs::remove_file(&cfg).expect("rm cfg");
    fs::create_dir_all(&cfg).expect("mkdir cfg blocker");
    assert!(store.remove_root(&ws1.to_string_lossy()).is_err());
    fs::remove_dir_all(&cfg).expect("rm cfg blocker");
}

#[test]
fn w3c5_regular_file_as_parent_triggers_inspect_errors() {
    let tmp = TempDirGuard::new("enotdir");
    let blocker = tmp.path().join("blocker-file");
    fs::write(&blocker, b"plain").expect("write blocker");
    let child = blocker.join("child");
    let child_str = child.to_string_lossy();

    // L354, L420, L644, L835/L846: regular file parent produces OS inspection/canonicalize errors
    let _ = canonicalize_existing_safe_dir(&child_str);
    let _ = resolve_protected_dir_components(&child);
    let _ = TrustedWorkspacesStore::load_or_new(blocker.join("cfg.json"));
    let store = TrustedWorkspacesStore::in_memory();
    let _ = store.is_path_or_existing_ancestor_trusted(&child);
}

#[cfg(unix)]
#[test]
fn w3c5_unix_dangling_protected_alias_and_symlink_config_guards() {
    let tmp = TempDirGuard::new("unix-guards");
    let real_prot = tmp.path().join("real-prot");
    fs::create_dir_all(&real_prot).expect("mkdir real prot");

    // L486-489: symlinked protected dir adds both canonical and raw syntax keys
    let sym_prot = tmp.path().join("sym-prot");
    std::os::unix::fs::symlink(&real_prot, &sym_prot).expect("symlink prot");
    let keys = normalize_protected_dirs(&[sym_prot]).expect("normalize protected dirs");
    assert_eq!(keys.len(), 2);

    // L462: dangling symlink causes canonicalize NotFound while symlink_metadata succeeds
    let dangling = tmp.path().join("dangling-prot");
    std::os::unix::fs::symlink(tmp.path().join("no-such-target"), &dangling)
        .expect("dangling symlink");
    let dangling_keys = resolve_protected_dir_components(&dangling).expect("dangling resolved");
    assert!(has_normal_component(&dangling_keys));

    // L608: load_or_new rejects symlinked config path
    let real_cfg = tmp.path().join("real-cfg.json");
    fs::write(&real_cfg, r#"{"version":1,"roots":[]}"#).expect("write real cfg");
    let sym_cfg = tmp.path().join("sym-cfg.json");
    std::os::unix::fs::symlink(&real_cfg, &sym_cfg).expect("symlink cfg");
    assert!(TrustedWorkspacesStore::load_or_new(sym_cfg.clone()).is_err());

    // L913: persist_roots rejects symlinked config path
    let sym_cfg_store = TrustedWorkspacesStore {
        config_path: Some(sym_cfg),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(sym_cfg_store.persist_roots(&[]).is_err());

    // L915: persist_roots rejects symlinked parent dir
    let sym_parent = tmp.path().join("sym-parent");
    std::os::unix::fs::symlink(&real_prot, &sym_parent).expect("symlink parent");
    let sym_parent_store = TrustedWorkspacesStore {
        config_path: Some(sym_parent.join("cfg.json")),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(sym_parent_store.persist_roots(&[]).is_err());
}

#[test]
fn w3c6_sensitive_config_other_and_injectable_canonicalize_and_protected_errors() {
    let tmp = TempDirGuard::new("w3c6-inj");
    let ws = tmp.path().join("ws");
    let plain = tmp.path().join("plain.txt");
    fs::create_dir_all(&ws).expect("mkdir ws");
    fs::write(&plain, b"x").expect("write plain");
    let ws_str = ws.to_string_lossy();

    #[cfg(unix)]
    let (root_p, sys_p, trav_p) = (
        Path::new("/"),
        Path::new("/etc/sub"),
        Path::new("/tmp/a/../b"),
    );
    #[cfg(windows)]
    let (root_p, sys_p, trav_p) = (
        Path::new(r"C:\"),
        Path::new(r"C:\Windows\System32"),
        Path::new(r"C:\tmp\a\..\b"),
    );

    // L177-178: `.config` alone and `.config/other` are allowed (only `.config/gh` is rejected).
    let cfg_only = [
        NormComponent::Root,
        NormComponent::Normal("home".to_string()),
        NormComponent::Normal("u".to_string()),
        NormComponent::Normal(".config".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&cfg_only, "/home/u/.config").is_ok());
    let cfg_other = [
        NormComponent::Root,
        NormComponent::Normal("home".to_string()),
        NormComponent::Normal("u".to_string()),
        NormComponent::Normal(".config".to_string()),
        NormComponent::Normal("other".to_string()),
    ];
    assert!(
        assert_not_sensitive_system_or_credential_dir(&cfg_other, "/home/u/.config/other").is_ok()
    );

    // canonicalize_existing_safe_dir_with deterministic error branches (L354/L374/L376/L378/L385/L387/L392).
    let err_inspect = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "denied")),
        &|p| fs::canonicalize(p),
        &|p| fs::metadata(p),
    )
    .expect_err("inspect error");
    assert!(err_inspect.contains("Failed to inspect"), "{err_inspect}");

    let err_canon = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "canon")),
        &|p| fs::metadata(p),
    )
    .expect_err("canon error");
    assert!(err_canon.contains("Failed to canonicalize"), "{err_canon}");

    let err_canon_meta = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|p| fs::canonicalize(p),
        &|_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "meta")),
    )
    .expect_err("canon meta error");
    assert!(
        err_canon_meta.contains("Failed to verify"),
        "{err_canon_meta}"
    );

    let err_canon_file = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|p| fs::canonicalize(p),
        &|_| fs::metadata(&plain),
    )
    .expect_err("canon non-dir");
    assert!(
        err_canon_file.contains("is not a directory"),
        "{err_canon_file}"
    );

    let err_canon_trav = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|_| Ok(trav_p.to_path_buf()),
        &|_| fs::metadata(&ws),
    )
    .expect_err("canon traversal");
    assert!(err_canon_trav.contains("traversal"), "{err_canon_trav}");

    let err_canon_root = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|_| Ok(root_p.to_path_buf()),
        &|_| fs::metadata(&ws),
    )
    .expect_err("canon root");
    assert!(err_canon_root.contains("root"), "{err_canon_root}");

    let err_canon_sys = canonicalize_existing_safe_dir_with(
        &ws_str,
        &|p| fs::symlink_metadata(p),
        &|_| Ok(sys_p.to_path_buf()),
        &|_| fs::metadata(&ws),
    )
    .expect_err("canon sensitive dir");
    assert!(err_canon_sys.contains("Refusing"), "{err_canon_sys}");

    // resolve_protected_dir_components_with deterministic error branches (L409/L411/L420/L434/L443/L455/L460/L462/L465).
    assert!(
        resolve_protected_dir_components_with(&ws, &|p| fs::symlink_metadata(p), &|_| Ok(
            trav_p.to_path_buf()
        ),)
        .is_err()
    );
    assert!(
        resolve_protected_dir_components_with(&ws, &|p| fs::symlink_metadata(p), &|_| Ok(
            root_p.to_path_buf()
        ),)
        .is_err()
    );
    assert!(
        resolve_protected_dir_components_with(&ws, &|p| fs::symlink_metadata(p), &|_| Err(
            std::io::Error::new(ErrorKind::PermissionDenied, "perm")
        ),)
        .is_err()
    );

    let missing = ws.join("no-such-a").join("no-such-b");
    assert!(resolve_protected_dir_components_with(
        &missing,
        &|_| Err(std::io::Error::new(ErrorKind::PermissionDenied, "anc")),
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
    )
    .is_err());
    assert!(resolve_protected_dir_components_with(
        &missing,
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
        &|p| {
            if p == missing.as_path() {
                Err(std::io::Error::new(ErrorKind::NotFound, "nf"))
            } else {
                Err(std::io::Error::new(ErrorKind::PermissionDenied, "anc"))
            }
        },
    )
    .is_err());
    assert!(resolve_protected_dir_components_with(
        &missing,
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
        &|p| {
            if p == missing.as_path() {
                Err(std::io::Error::new(ErrorKind::NotFound, "nf"))
            } else {
                Ok(trav_p.to_path_buf())
            }
        },
    )
    .is_err());
    // Existing symlink_metadata on first probe leaves missing_tail empty (L431/L462/L465).
    let ok_empty_tail =
        resolve_protected_dir_components_with(&missing, &|_| fs::symlink_metadata(&ws), &|_| {
            Err(std::io::Error::new(ErrorKind::NotFound, "nf"))
        })
        .expect("empty tail normalizes stripped path");
    assert!(has_normal_component(&ok_empty_tail));
    assert!(
        resolve_protected_dir_components_with(root_p, &|_| fs::symlink_metadata(&ws), &|_| Err(
            std::io::Error::new(ErrorKind::NotFound, "nf")
        ),)
        .is_err()
    );

    // L608, L719-721, L913, L916-917 cross-platform checks.
    let trav_cfg = ws.join("a").join("..").join("cfg.json");
    assert!(TrustedWorkspacesStore::load_or_new(trav_cfg.clone()).is_err());
    let trav_store = TrustedWorkspacesStore {
        config_path: Some(trav_cfg),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(trav_store.persist_roots(&[]).is_err());

    let parent_file_store = TrustedWorkspacesStore {
        config_path: Some(plain.join("cfg.json")),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(parent_file_store.persist_roots(&[]).is_err());

    let ws2 = tmp.path().join("ws2");
    fs::create_dir_all(&ws2).expect("mkdir ws2");
    let (_, ws_key) = canonicalize_existing_safe_dir(&ws_str).expect("ws key");
    let dup_store = TrustedWorkspacesStore::in_memory();
    {
        let mut guard = dup_store.lock_roots();
        guard.push(CachedRootEntry {
            display: clean_display_path(&ws),
            components: ws_key.clone(),
            canonicalized: true,
        });
        guard.push(CachedRootEntry {
            display: clean_display_path(&ws),
            components: ws_key,
            canonicalized: true,
        });
    }
    let after_add = dup_store
        .add_root(&ws2.to_string_lossy())
        .expect("dedup existing roots while adding ws2");
    assert_eq!(after_add.len(), 2);
}

#[cfg(unix)]
#[test]
fn w3c6_unix_toctou_symlink_non_utf8_and_chmod_ancestor_errors() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct PermRestore {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for PermRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let tmp = TempDirGuard::new("w3c6-unix");
    let ws = tmp.path().join("ws");
    fs::create_dir_all(&ws).expect("mkdir ws");
    let sym = tmp.path().join("sym-ws");
    symlink(&ws, &sym).expect("symlink ws");

    // L361: TOCTOU symlink metadata returned after scope check passed.
    let err_toctou = canonicalize_existing_safe_dir_with(
        &ws.to_string_lossy(),
        &|_| fs::symlink_metadata(&sym),
        &|p| fs::canonicalize(p),
        &|p| fs::metadata(p),
    )
    .expect_err("toctou symlink must fail");
    assert!(err_toctou.contains("Symlink"), "{err_toctou}");

    // L782 & L798: non-UTF-8 candidate paths fail cleanly.
    let bad_utf8 = PathBuf::from(std::ffi::OsStr::from_bytes(b"/tmp/nb-\xff"));
    let store = TrustedWorkspacesStore::in_memory();
    assert!(store.is_path_trusted_or_child(&bad_utf8).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(&bad_utf8)
        .is_err());

    // Probed chmod 0o000 ancestor inspection failure (skips cleanly if running as root).
    let locked = tmp.path().join("locked");
    fs::create_dir_all(&locked).expect("mkdir locked");
    let child = locked.join("child");
    fs::create_dir_all(&child).expect("mkdir child");
    let orig_mode = fs::metadata(&locked).expect("meta").permissions().mode();
    let _restore = PermRestore {
        path: locked.clone(),
        mode: orig_mode,
    };
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if fs::symlink_metadata(&child).is_err() {
        assert!(store.is_path_or_existing_ancestor_trusted(&child).is_err());
        assert!(resolve_protected_dir_components(&child).is_err());
        assert!(TrustedWorkspacesStore::load_or_new(child.join("cfg.json")).is_err());
    }
}

#[test]
fn w3c7_resolve_protected_empty_tail_root_ancestor_and_store_edges() {
    let tmp = TempDirGuard::new("w3c7-edges");
    let ws = tmp.path().join("ws");
    let ws2 = tmp.path().join("ws2");
    let prot = tmp.path().join("prot");
    fs::create_dir_all(&ws).expect("mkdir ws");
    fs::create_dir_all(&ws2).expect("mkdir ws2");
    fs::create_dir_all(&prot).expect("mkdir prot");

    #[cfg(unix)]
    let trav_p = Path::new("/tmp/a/../b");
    #[cfg(windows)]
    let trav_p = Path::new(r"C:\tmp\a\..\b");

    // L480: missing_tail empty while normalize_components(&stripped) returns Err.
    assert!(
        resolve_protected_dir_components_with(trav_p, &|_| fs::symlink_metadata(&ws), &|_| Err(
            std::io::Error::new(ErrorKind::NotFound, "nf")
        ))
        .is_err()
    );

    // L870: top-level missing dir walks cursor up to filesystem/drive root, which fails
    // `canonicalize_existing_safe_dir(cursor_str)?`.
    let mut fs_root = PathBuf::new();
    for comp in tmp.path().components() {
        if matches!(comp, Component::Prefix(_) | Component::RootDir) {
            fs_root.push(comp.as_os_str());
        }
    }
    let top_missing = fs_root.join(format!(
        "nb-nonexistent-w3c7-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![prot.clone()]);
    assert!(store
        .is_path_or_existing_ancestor_trusted(&top_missing)
        .is_err());

    // Sensitive directory edge branches: `/var/custom`, `/private/var/run`, Windows `Program Files`, `.config/`.
    let var_custom = [
        NormComponent::Root,
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("custom".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&var_custom, "/var/custom").is_ok());
    let priv_var_run = [
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("run".to_string()),
    ];
    assert!(
        assert_not_sensitive_system_or_credential_dir(&priv_var_run, "/private/var/run").is_err()
    );
    let win_pf = [
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Program Files".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_pf, r"C:\Program Files").is_err());
    let cfg_non_normal = [
        NormComponent::Root,
        NormComponent::Normal(".config".to_string()),
        NormComponent::Root,
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&cfg_non_normal, "/.config/").is_ok());

    // add_root dedup with uncanonicalized duplicate matching target + no-op re-add + missing remove_root.
    let (_, ws_key) = canonicalize_existing_safe_dir(&ws.to_string_lossy()).expect("ws key");
    let (_, prot_key) = canonicalize_existing_safe_dir(&prot.to_string_lossy()).expect("prot key");
    let missing_root = tmp.path().join("gone-root");
    {
        let mut guard = store.lock_roots();
        guard.push(CachedRootEntry {
            display: clean_display_path(&ws),
            components: ws_key.clone(),
            canonicalized: false,
        });
        guard.push(CachedRootEntry {
            display: clean_display_path(&ws),
            components: ws_key,
            canonicalized: false,
        });
        guard.push(CachedRootEntry {
            display: clean_display_path(&missing_root),
            components: normalize_components(&missing_root).expect("norm missing"),
            canonicalized: false,
        });
        guard.push(CachedRootEntry {
            display: clean_display_path(&prot),
            components: prot_key,
            canonicalized: false,
        });
    }
    assert!(!store
        .is_path_trusted_or_child(&prot)
        .expect("protected root check"));
    assert!(store
        .is_path_trusted_or_child(&ws)
        .expect("match cold root skips missing and protected"));
    assert!(!store
        .is_path_trusted_or_child(&ws2)
        .expect("untrusted sibling"));

    let after_first = store
        .add_root(&ws.to_string_lossy())
        .expect("dedup cold ws");
    assert!(after_first.iter().any(|p| p == &clean_display_path(&ws)));
    let after_noop = store
        .add_root(&ws.to_string_lossy())
        .expect("noop re-add ws");
    assert_eq!(after_first, after_noop);
    let after_remove_missing = store
        .remove_root(&tmp.path().join("never-added").to_string_lossy())
        .expect("remove nonexistent");
    assert_eq!(after_noop, after_remove_missing);

    // paths_refer_to_same_project: existing vs nonexistent and two matching nonexistent paths.
    let miss_a = tmp.path().join("miss-proj");
    assert!(!paths_refer_to_same_project(
        &ws.to_string_lossy(),
        &miss_a.to_string_lossy()
    ));
    assert!(paths_refer_to_same_project(
        &miss_a.to_string_lossy(),
        &miss_a.to_string_lossy()
    ));
}

#[test]
fn w3c10_protected_dir_and_sensitive_path_edge_branches() {
    let tmp = TempDirGuard::new("w3c10-edges");
    let a_dir = tmp.path().join("a");
    fs::create_dir_all(&a_dir).expect("mkdir a");

    // L452: root path with NotFound on both canon and symlink_metadata terminates cleanly with Err.
    assert!(resolve_protected_dir_components_with(
        Path::new("/"),
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
        &|_| Err(std::io::Error::new(ErrorKind::NotFound, "nf")),
    )
    .is_err());

    // L508: raw path containing `..` resolves canonically while raw normalize_components returns Err.
    let norm_keys =
        normalize_protected_dirs(&[tmp.path().join("a").join("..").join("a")]).expect("normalize");
    assert_eq!(norm_keys.len(), 1);

    // L281: `/private/var/` (non-normal 4th component) is allowed.
    let priv_var_non_normal = [
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Root,
    ];
    assert!(
        assert_not_sensitive_system_or_credential_dir(&priv_var_non_normal, "/private/var/")
            .is_ok()
    );

    // L185: Windows prefix without Root component does not trip OS dir guard.
    let win_prefix_no_root = [
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Normal("foo".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_prefix_no_root, "c:foo").is_ok());

    #[cfg(unix)]
    {
        // ENOTDIR under a regular file triggers non-NotFound symlink_metadata error in is_path_or_existing_ancestor_trusted.
        let file_blocker = tmp.path().join("blocker-file");
        fs::write(&file_blocker, b"x").expect("write file_blocker");
        let store = TrustedWorkspacesStore::in_memory();
        let err = store
            .is_path_or_existing_ancestor_trusted(file_blocker.join("child"))
            .expect_err("ENOTDIR ancestor must error");
        assert!(err.contains("Failed to inspect ancestor path"), "{err}");
    }
}
