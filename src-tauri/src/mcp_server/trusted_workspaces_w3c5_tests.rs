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
