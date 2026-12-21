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
            "nb-trusted-ws-w3c3-{tag}-{}-{}",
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
fn w3c3_normalize_curdir_private_var_and_compare_root() {
    let tmp = TempDirGuard::new("curdir");
    let with_dot = tmp.path().join(".").join("sub");
    let clean = tmp.path().join("sub");
    assert_eq!(
        normalize_components(&with_dot).expect("curdir ok"),
        normalize_components(&clean).expect("clean ok")
    );

    #[cfg(not(windows))]
    {
        let other_comps = normalize_components(Path::new("/private/var/other")).expect("ok");
        assert!(
            assert_not_sensitive_system_or_credential_dir(&other_comps, "/private/var/other")
                .is_ok()
        );
        let db_comps = normalize_components(Path::new("/private/var/db")).expect("ok");
        assert!(
            assert_not_sensitive_system_or_credential_dir(&db_comps, "/private/var/db").is_err()
        );
        assert!(normalized_project_key_for_compare("/").is_err());
    }

    #[cfg(windows)]
    {
        assert!(normalized_project_key_for_compare(r"C:\").is_err());
    }
}

#[test]
fn w3c3_fail_closed_store_legacy_list_and_persist_errors() {
    let tmp = TempDirGuard::new("legacy");
    let ws = tmp.path().join("ws");
    let prot = tmp.path().join("protected");
    fs::create_dir_all(&ws).expect("mkdir ws");
    fs::create_dir_all(&prot).expect("mkdir prot");

    let locked = TrustedWorkspacesStore::in_memory_fail_closed("test-reason");
    assert!(locked.is_write_disabled());
    assert!(locked.is_fail_closed());
    assert!(locked.add_root(&ws.to_string_lossy()).is_err());
    assert!(locked.remove_root(&ws.to_string_lossy()).is_err());
    assert!(locked.is_path_trusted_or_child(&ws).is_err());
    assert!(locked.is_path_or_existing_ancestor_trusted(&ws).is_err());

    // LegacyList JSON skips invalid/protected entries and deduplicates
    let cfg_path = tmp.path().join("legacy.json");
    let legacy = serde_json::json!([
        "relative/path",
        prot.to_string_lossy(),
        ws.to_string_lossy(),
        ws.to_string_lossy(),
    ]);
    fs::write(&cfg_path, serde_json::to_string(&legacy).unwrap()).expect("write legacy");
    let store =
        TrustedWorkspacesStore::load_or_new_with_protected_dirs(cfg_path, vec![prot.clone()])
            .expect("load legacy");
    assert_eq!(store.get_roots().len(), 1);

    // Ancestor checks: sensitive segment & protected dir under trusted root rejected
    let ssh_child = ws.join(".ssh").join("keys");
    assert!(store
        .is_path_or_existing_ancestor_trusted(&ssh_child)
        .is_err());
    let prot_child = prot.join("future-dir");
    assert!(store
        .is_path_or_existing_ancestor_trusted(&prot_child)
        .is_err());

    // persist_roots fails when parent is a regular file
    let file_parent = tmp.path().join("file-parent");
    fs::write(&file_parent, b"not-a-dir").expect("write file parent");
    let bad_store = TrustedWorkspacesStore {
        config_path: Some(file_parent.join("cfg.json")),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(bad_store.persist_roots(&[]).is_err());
}

#[cfg(windows)]
#[test]
fn w3c3_windows_remove_root_by_case_alias() {
    let tmp = TempDirGuard::new("win-rm");
    let ws = tmp.path().join("MyProj");
    fs::create_dir_all(&ws).expect("mkdir ws");
    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&ws.to_string_lossy()).expect("add");
    assert_eq!(store.get_roots().len(), 1);
    let alias = ws.to_string_lossy().replace('\\', "/").to_ascii_uppercase();
    let remaining = store.remove_root(&alias).expect("remove by alias");
    assert!(remaining.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c3_unix_non_utf8_and_symlink_error_paths() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let tmp = TempDirGuard::new("unix");
    let ws = tmp.path().join("ws");
    fs::create_dir_all(&ws).expect("mkdir ws");
    let sym = tmp.path().join("sym-ws");
    std::os::unix::fs::symlink(&ws, &sym).expect("symlink ws");

    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&ws.to_string_lossy()).expect("add ws");

    let non_utf8 = PathBuf::from(OsString::from_vec(vec![b'/', 0xff, 0xfe]));
    assert!(store.is_path_trusted_or_child(&non_utf8).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(&non_utf8)
        .is_err());

    assert!(canonicalize_existing_safe_dir(&sym.to_string_lossy()).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(sym.join("child"))
        .is_err());
}

#[test]
fn w3c4_normalize_components_skips_explicit_curdir_segment() {
    // Path::join(".") strips intermediate CurDir on stdlib, so build raw `&str` paths directly.
    let rel_dot = normalize_components(Path::new("./sub")).expect("rel curdir ok");
    let rel_clean = normalize_components(Path::new("sub")).expect("rel clean ok");
    assert_eq!(rel_dot, rel_clean);

    #[cfg(not(windows))]
    {
        let abs_dot = normalize_components(Path::new("/tmp/a/./b")).expect("abs curdir ok");
        let abs_clean = normalize_components(Path::new("/tmp/a/b")).expect("abs clean ok");
        assert_eq!(abs_dot, abs_clean);
    }
    #[cfg(windows)]
    {
        let abs_dot = normalize_components(Path::new(r"C:\tmp\a\.\b")).expect("abs curdir ok");
        let abs_clean = normalize_components(Path::new(r"C:\tmp\a\b")).expect("abs clean ok");
        assert_eq!(abs_dot, abs_clean);
    }
}
