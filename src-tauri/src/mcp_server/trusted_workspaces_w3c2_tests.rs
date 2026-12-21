// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-trusted-ws-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c2_root_sensitive_dirs_and_protected_dir_edges() {
    #[cfg(windows)]
    {
        assert!(is_component_prefix_path(Path::new(r"C:\"), Path::new(r"C:\proj")).is_err());
        assert!(validate_basic_absolute_dir_syntax(r"C:\Windows\System32").is_err());
        assert!(validate_basic_absolute_dir_syntax(r"C:\Users\me\.config\gh").is_err());
        assert!(validate_basic_absolute_dir_syntax(r"C:\Users\me\.ssh").is_err());
    }
    #[cfg(not(windows))]
    {
        assert!(is_component_prefix_path(Path::new("/"), Path::new("/tmp/x")).is_err());
        for bad in [
            "/etc",
            "/var",
            "/var/log",
            "/private",
            "/private/etc",
            "/private/var",
            "/private/var/log",
            "/home/u/.config/gh",
            "/home/u/.ssh",
        ] {
            assert!(
                validate_basic_absolute_dir_syntax(bad).is_err(),
                "must reject {bad}"
            );
        }
    }

    assert!(resolve_protected_dir_components(Path::new("")).is_err());
    assert!(resolve_protected_dir_components(Path::new("relative/dir")).is_err());
    #[cfg(not(windows))]
    assert!(resolve_protected_dir_components(Path::new("/")).is_err());

    let tmp = TempDirGuard::new("prot");
    // Canonicalize so Windows CI 8.3 short paths (e.g. RUNNER~1) match resolve_protected_dir_components.
    let base = fs::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let protected_missing = base.join("protected").join("missing-b");
    let comps =
        resolve_protected_dir_components(&protected_missing).expect("missing tail resolved");
    assert!(has_normal_component(&comps));

    let allowed = base.join("allowed-ws");
    fs::create_dir_all(&allowed).unwrap();
    let allowed_str = allowed.to_string_lossy().to_string();
    let dedup = deduplicate_loaded_roots(
        vec![
            "".to_string(),
            "/etc".to_string(),
            protected_missing.to_string_lossy().to_string(),
            base.to_string_lossy().to_string(),
            allowed_str.clone(),
            allowed_str,
        ],
        &[comps],
    );
    assert_eq!(dedup.len(), 1);
}

#[test]
fn w3c2_load_or_new_rejects_dir_empty_malformed_and_ancestor_non_dir() {
    let tmp = TempDirGuard::new("load");
    assert!(TrustedWorkspacesStore::load_or_new(PathBuf::new()).is_err());

    // Config path is a directory -> not a regular file
    let dir_cfg = tmp.path().join("cfg-dir");
    fs::create_dir_all(&dir_cfg).unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(dir_cfg).is_err());

    // Empty config file -> empty store
    let empty_cfg = tmp.path().join("empty.json");
    fs::write(&empty_cfg, "   \n").unwrap();
    let empty_store = TrustedWorkspacesStore::load_or_new(empty_cfg).expect("empty ok");
    assert!(empty_store.get_roots().is_empty());

    // Malformed JSON -> Err
    let bad_cfg = tmp.path().join("bad.json");
    fs::write(&bad_cfg, "{not-json").unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(bad_cfg).is_err());

    // is_path_or_existing_ancestor_trusted: regular file ancestor & missing tail
    let proj = tmp.path().join("proj");
    fs::create_dir_all(&proj).unwrap();
    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&proj.to_string_lossy()).unwrap();

    let file_anc = tmp.path().join("plain.txt");
    fs::write(&file_anc, b"hi").unwrap();
    assert!(store
        .is_path_or_existing_ancestor_trusted(file_anc.join("child"))
        .is_err());

    let missing_child = proj.join("future").join("nested");
    assert!(store
        .is_path_or_existing_ancestor_trusted(&missing_child)
        .unwrap());

    // normalized_project_key_for_compare: missing valid dir returns (false, _), root returns Err
    #[cfg(not(windows))]
    assert!(normalized_project_key_for_compare("/").is_err());
    #[cfg(windows)]
    assert!(normalized_project_key_for_compare(r"C:\").is_err());

    let (exists, _) = normalized_project_key_for_compare(&missing_child.to_string_lossy()).unwrap();
    assert!(!exists);
    assert!(!paths_refer_to_same_project(
        &proj.to_string_lossy(),
        &missing_child.to_string_lossy()
    ));

    #[cfg(unix)]
    {
        let real_cfg = tmp.path().join("real.json");
        fs::write(&real_cfg, "[]").unwrap();
        let sym_cfg = tmp.path().join("sym.json");
        std::os::unix::fs::symlink(&real_cfg, &sym_cfg).unwrap();
        assert!(TrustedWorkspacesStore::load_or_new(sym_cfg.clone()).is_err());

        let sym_store = TrustedWorkspacesStore {
            config_path: Some(sym_cfg),
            roots: Mutex::new(Vec::new()),
            protected_dirs: Vec::new(),
            write_disabled_reason: None,
        };
        assert!(sym_store.persist_roots(&[]).is_err());
    }
}
