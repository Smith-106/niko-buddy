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
            "nb-trusted-ws-{prefix}-{}-{}",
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

#[cfg(windows)]
fn create_dir_junction(link: &Path, target: &Path) -> bool {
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

#[test]
fn rejects_empty_relative_traversal_control_and_filesystem_roots() {
    let store = TrustedWorkspacesStore::in_memory();

    for invalid in [
        "",
        "   ",
        "\0",
        "C:\\work\n",
        "rel/dir",
        "./here",
        "../escape",
        r"C:\a\..\b",
    ] {
        let add_err = store
            .add_root(invalid)
            .expect_err(&format!("add_root must reject `{invalid}`"));
        assert!(!add_err.is_empty());
        let check_err = store
            .is_path_trusted_or_child(invalid)
            .expect_err(&format!("is_path_trusted_or_child must reject `{invalid}`"));
        assert!(!check_err.is_empty());
    }

    #[cfg(windows)]
    {
        for root in [
            r"C:\",
            "C:/",
            r"\\?\C:\",
            "C:rel",
            r"\\server\share",
            r"\\.\C:\work",
        ] {
            let err = store
                .add_root(root)
                .expect_err(&format!("add_root must reject `{root}`"));
            assert!(!err.is_empty());
            assert!(
                store.is_path_trusted_or_child(root).is_err(),
                "is_path_trusted_or_child must reject `{root}`"
            );
        }
    }

    #[cfg(not(windows))]
    {
        assert!(store.add_root("/").is_err());
        assert!(store.is_path_trusted_or_child("/").is_err());
    }
}

#[test]
fn rejects_missing_path_and_regular_files() {
    let tmp = TempDir::new("non-dir");
    let missing = tmp.path().join("missing");
    let file = tmp.path().join("note.md");
    fs::write(&file, "# hello").unwrap();

    let store = TrustedWorkspacesStore::in_memory();
    let err_missing = store.add_root(&missing.to_string_lossy()).unwrap_err();
    assert!(err_missing.contains("does not exist"), "{err_missing}");

    let err_file = store.add_root(&file.to_string_lossy()).unwrap_err();
    assert!(err_file.contains("directory"), "{err_file}");

    assert!(store.is_path_trusted_or_child(&missing).is_err());
    assert!(store.is_path_trusted_or_child(&file).is_err());
}

#[test]
fn prevents_prefix_spoofing_across_sibling_directories() {
    let tmp = TempDir::new("prefix-boundary");
    let proj = tmp.path().join("proj");
    let proj_child = proj.join("book-1");
    let proj2 = tmp.path().join("proj2");
    let proj2_child = proj2.join("book-2");
    fs::create_dir_all(&proj_child).unwrap();
    fs::create_dir_all(&proj2_child).unwrap();

    let store = TrustedWorkspacesStore::in_memory();
    store
        .add_root(&proj.to_string_lossy())
        .expect("add proj root");

    assert!(store.is_path_trusted_or_child(&proj).unwrap());
    assert!(store.is_path_trusted_or_child(&proj_child).unwrap());
    assert!(!store.is_path_trusted_or_child(&proj2).unwrap());
    assert!(!store.is_path_trusted_or_child(&proj2_child).unwrap());

    // 直接断言 POSIX 与 Windows 风格路径组件边界前缀（/work vs /work2，C:\proj vs C:\proj2）
    assert!(is_component_prefix_path(Path::new("/work"), Path::new("/work")).unwrap());
    assert!(is_component_prefix_path(Path::new("/work"), Path::new("/work/sub")).unwrap());
    assert!(!is_component_prefix_path(Path::new("/work"), Path::new("/work2")).unwrap());
    assert!(!is_component_prefix_path(Path::new("/work"), Path::new("/work2/sub")).unwrap());

    #[cfg(windows)]
    {
        assert!(!is_component_prefix_path(Path::new(r"C:\proj"), Path::new(r"C:\proj2")).unwrap());
        assert!(
            is_component_prefix_path(Path::new(r"\\?\C:\Proj"), Path::new("c:/proj/Book1"))
                .unwrap()
        );
    }
}

#[test]
fn deduplicates_normalizes_and_persists_across_reload() {
    let tmp = TempDir::new("persist");
    let config_file = tmp.path().join("config").join("trusted-workspaces.json");
    let root_dir = tmp.path().join("WorkspaceA");
    fs::create_dir_all(&root_dir).unwrap();

    let store = TrustedWorkspacesStore::load_or_new(config_file.clone()).expect("load fresh store");
    assert!(store.get_roots().is_empty());

    let first = store
        .add_root(&root_dir.to_string_lossy())
        .expect("add root");
    assert_eq!(first.len(), 1);
    assert!(!first[0].starts_with(r"\\?\"));

    let with_trailing = format!("{}/", root_dir.to_string_lossy().replace('\\', "/"));
    let second = store.add_root(&with_trailing).expect("dedup root");
    assert_eq!(second.len(), 1, "duplicate root must deduplicate in-place");

    #[cfg(windows)]
    {
        let upper = root_dir.to_string_lossy().to_uppercase();
        let third = store
            .add_root(&format!(r"\\?\{upper}"))
            .expect("dedup case + verbatim");
        assert_eq!(third.len(), 1);
        assert!(store
            .is_path_trusted_or_child(format!(
                r"\\?\{}",
                root_dir.to_string_lossy().to_lowercase()
            ))
            .unwrap());
    }

    drop(store);

    let reloaded =
        TrustedWorkspacesStore::load_or_new(config_file.clone()).expect("reload persisted store");
    assert_eq!(reloaded.get_roots(), first);
    assert!(reloaded.is_path_trusted_or_child(&root_dir).unwrap());

    let after_remove = reloaded.remove_root(&with_trailing).expect("remove root");
    assert!(after_remove.is_empty());

    let reloaded_after_remove =
        TrustedWorkspacesStore::load_or_new(config_file).expect("reload after remove");
    assert!(reloaded_after_remove.get_roots().is_empty());
}

#[test]
fn allows_removing_deleted_root_and_checks_ancestor_for_new_paths() {
    let tmp = TempDir::new("deleted-and-ancestor");
    let base = fs::canonicalize(tmp.path()).unwrap();
    let config_file = base.join("trusted-workspaces.json");
    let workspace = base.join("workspace");
    let sibling = base.join("workspace2");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&sibling).unwrap();

    let store = TrustedWorkspacesStore::load_or_new(config_file).unwrap();
    store.add_root(&workspace.to_string_lossy()).unwrap();

    let future_child = workspace.join("author-sub").join("novel-1");
    assert!(store
        .is_path_or_existing_ancestor_trusted(&future_child)
        .unwrap());
    assert!(!store
        .is_path_or_existing_ancestor_trusted(sibling.join("novel-2"))
        .unwrap());

    // 删除磁盘目录后仍应能从白名单移除该失效条目
    fs::remove_dir_all(&workspace).unwrap();
    assert!(store.is_path_trusted_or_child(&workspace).is_err());
    let after_remove = store.remove_root(&workspace.to_string_lossy()).unwrap();
    assert!(after_remove.is_empty());
}

#[test]
fn rejects_symlinks_and_windows_junctions() {
    let tmp = TempDir::new("symlink-junction");
    let outside = tmp.path().join("outside");
    let trusted = tmp.path().join("trusted");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&trusted).unwrap();

    let linked_root = tmp.path().join("linked_root");
    let linked_child = trusted.join("linked_child");

    #[cfg(unix)]
    let created = std::os::unix::fs::symlink(&outside, &linked_root).is_ok()
        && std::os::unix::fs::symlink(&outside, &linked_child).is_ok();
    #[cfg(windows)]
    let created =
        create_dir_junction(&linked_root, &outside) && create_dir_junction(&linked_child, &outside);

    assert!(created, "test requires symlink/junction creation");

    let store = TrustedWorkspacesStore::in_memory();
    let add_err = store
        .add_root(&linked_root.to_string_lossy())
        .expect_err("symlink/junction root must be rejected");
    assert!(
        add_err.contains("symlink") || add_err.contains("reparse"),
        "unexpected error: {add_err}"
    );

    store
        .add_root(&trusted.to_string_lossy())
        .expect("add clean trusted root");
    assert!(
        store.is_path_trusted_or_child(&linked_child).is_err(),
        "junction/symlink child inside trusted root must be rejected"
    );
    assert!(
        store.is_path_trusted_or_child(&linked_root).is_err(),
        "junction/symlink root must be rejected"
    );
    assert!(!store.is_path_trusted_or_child(&outside).unwrap());

    #[cfg(windows)]
    {
        let _ = fs::remove_dir(&linked_root);
        let _ = fs::remove_dir(&linked_child);
    }
}

#[test]
fn load_rejects_corrupt_json_without_clobbering_file() {
    let tmp = TempDir::new("corrupt");
    let config_file = tmp.path().join("trusted-workspaces.json");
    fs::write(&config_file, "{ invalid json").unwrap();

    let err = TrustedWorkspacesStore::load_or_new(config_file.clone()).unwrap_err();
    assert!(err.contains("Malformed JSON"), "{err}");
    assert_eq!(fs::read_to_string(&config_file).unwrap(), "{ invalid json");
}

#[test]
fn paths_refer_to_same_project_handles_slashes_case_verbatim_and_rejects_traversal_or_junctions() {
    let tmp = TempDir::new("same-project");
    let real_a = tmp.path().join("BookOne");
    let real_b = tmp.path().join("BookTwo");
    fs::create_dir_all(&real_a).unwrap();
    fs::create_dir_all(&real_b).unwrap();

    let real_a_slash = real_a.to_string_lossy().replace('\\', "/") + "/";
    assert!(paths_refer_to_same_project(
        &real_a.to_string_lossy(),
        &real_a_slash
    ));
    assert!(!paths_refer_to_same_project(
        &real_a.to_string_lossy(),
        &real_b.to_string_lossy()
    ));

    #[cfg(windows)]
    {
        let upper_mock = r"C:\Work\MockNovel\";
        let lower_mock = r"\\?\c:/work/mocknovel";
        assert!(paths_refer_to_same_project(upper_mock, lower_mock));
        assert!(!paths_refer_to_same_project(
            r"C:\Work\BookA",
            r"C:\Work\BookB"
        ));
        let verb_real = format!(r"\\?\{}", real_a.to_string_lossy());
        assert!(paths_refer_to_same_project(
            &verb_real,
            &real_a_slash.to_lowercase()
        ));

        let linked = tmp.path().join("linked_book");
        if create_dir_junction(&linked, &real_a) {
            assert!(!paths_refer_to_same_project(
                &real_a.to_string_lossy(),
                &linked.to_string_lossy()
            ));
            let _ = fs::remove_dir(&linked);
        }
    }

    assert!(!paths_refer_to_same_project("", "/tmp/a"));
    assert!(!paths_refer_to_same_project(
        &real_a.to_string_lossy(),
        &format!("{}/../BookOne", real_a.to_string_lossy())
    ));
}

#[test]
fn rejects_sensitive_os_and_credential_directories() {
    let win_system = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Windows".to_string()),
        NormComponent::Normal("System32".to_string()),
    ];
    assert!(
        assert_not_sensitive_system_or_credential_dir(&win_system, r"C:\Windows\System32").is_err()
    );

    let win_program_files = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Program Files (x86)".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(
        &win_program_files,
        r"C:\Program Files (x86)"
    )
    .is_err());

    let win_user_temp = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Users".to_string()),
        NormComponent::Normal("niko".to_string()),
        NormComponent::Normal("AppData".to_string()),
        NormComponent::Normal("Local".to_string()),
        NormComponent::Normal("Temp".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(
        &win_user_temp,
        r"C:\Users\niko\AppData\Local\Temp"
    )
    .is_ok());

    for posix in [
        "/private",
        "/etc",
        "/usr/local",
        "/System/Library",
        "/private/etc",
        "/var",
        "/var/log",
        "/private/var/db",
    ] {
        let comps: Vec<NormComponent> = std::iter::once(NormComponent::Root)
            .chain(
                posix
                    .split('/')
                    .filter(|s| !s.is_empty())
                    .map(|s| NormComponent::Normal(s.to_string())),
            )
            .collect();
        assert!(
            assert_not_sensitive_system_or_credential_dir(&comps, posix).is_err(),
            "expected POSIX OS dir '{posix}' to be rejected"
        );
    }

    for allowed in [
        "/tmp/work",
        "/var/tmp/smoke",
        "/var/folders/ab/c",
        "/private/var/folders/ab/c",
    ] {
        let comps: Vec<NormComponent> = std::iter::once(NormComponent::Root)
            .chain(
                allowed
                    .split('/')
                    .filter(|s| !s.is_empty())
                    .map(|s| NormComponent::Normal(s.to_string())),
            )
            .collect();
        assert!(
            assert_not_sensitive_system_or_credential_dir(&comps, allowed).is_ok(),
            "expected temp/workspace dir '{allowed}' to stay allowed"
        );
    }

    let tmp = TempDir::new("cred-block");
    for seg in [".ssh", ".gnupg", ".aws", ".kube", ".gemini"] {
        let dir = tmp.path().join("home").join(seg);
        fs::create_dir_all(&dir).unwrap();
        let err = TrustedWorkspacesStore::in_memory()
            .add_root(&dir.to_string_lossy())
            .unwrap_err();
        assert!(err.contains(seg), "expected '{seg}' in error: {err}");
    }
    let gh_dir = tmp.path().join("home").join(".config").join("gh");
    fs::create_dir_all(&gh_dir).unwrap();
    let gh_err = TrustedWorkspacesStore::in_memory()
        .add_root(&gh_dir.to_string_lossy())
        .unwrap_err();
    assert!(
        gh_err.contains(".config/gh"),
        "expected '.config/gh' in error: {gh_err}"
    );
}

#[test]
fn protected_app_data_dir_blocks_self_child_ancestor_and_strips_on_load() {
    let tmp = TempDir::new("protected-dirs");
    let app_root = tmp.path().join("outer").join("app_data");
    let app_child = app_root.join("plugins");
    let ancestor = tmp.path().join("outer");
    let sibling_workspace = tmp.path().join("outer_workspace").join("books");
    fs::create_dir_all(&app_child).unwrap();
    fs::create_dir_all(&sibling_workspace).unwrap();

    let config_file = app_root.join("trusted-workspaces.json");
    let preseeded = serde_json::json!({
        "version": 1,
        "roots": [
            app_root.to_string_lossy(),
            app_child.to_string_lossy(),
            ancestor.to_string_lossy(),
            sibling_workspace.to_string_lossy(),
        ]
    });
    fs::write(
        &config_file,
        serde_json::to_string_pretty(&preseeded).unwrap(),
    )
    .unwrap();

    let store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
        config_file,
        vec![app_root.clone()],
    )
    .unwrap();

    // 从持久化加载时自动剥离受保护目录及其子目录/祖先目录，仅保留安全同级工作区
    assert_eq!(store.get_roots().len(), 1);
    assert!(store.is_path_trusted_or_child(&sibling_workspace).unwrap());
    assert!(!store.is_path_trusted_or_child(&app_root).unwrap());

    for blocked in [&app_root, &app_child, &ancestor] {
        let err = store.add_root(&blocked.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("protected application directory"),
            "unexpected: {err}"
        );
    }
}

#[test]
fn in_memory_with_protected_dirs_enforces_app_data_protection() {
    let tmp = TempDir::new("in-memory-protected");
    let ancestor = tmp.path().join("outer");
    let app_root = ancestor.join("app_data");
    let app_child = app_root.join("cache");
    let sibling_workspace = tmp.path().join("safe_books");
    fs::create_dir_all(&app_child).unwrap();
    fs::create_dir_all(&sibling_workspace).unwrap();

    let store = TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![app_root.clone()]);
    for blocked in [&app_root, &app_child, &ancestor] {
        let err = store.add_root(&blocked.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("protected application directory"),
            "unexpected: {err}"
        );
    }
    store
        .add_root(&sibling_workspace.to_string_lossy())
        .unwrap();
    assert!(store.is_path_trusted_or_child(&sibling_workspace).unwrap());
}

#[test]
fn uncreated_protected_app_data_dir_canonicalizes_existing_ancestor() {
    let tmp = TempDir::new("uncreated-protected");
    let existing_parent = tmp.path().join("existing_parent");
    fs::create_dir_all(&existing_parent).unwrap();
    // 目标 app_data_dir 尚未落盘，且经由带 .. 的相对路径或未规范化祖先传入
    let uncreated_app_dir = existing_parent.join("nested").join("app_data");
    let config_file = tmp.path().join("config").join("trusted-workspaces.json");

    let store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
        config_file,
        vec![uncreated_app_dir.clone()],
    )
    .unwrap();

    let ancestor_err = store
        .add_root(&existing_parent.to_string_lossy())
        .unwrap_err();
    assert!(
        ancestor_err.contains("protected application directory"),
        "unexpected ancestor err: {ancestor_err}"
    );

    let app_child = uncreated_app_dir.join("secrets");
    fs::create_dir_all(&app_child).unwrap();
    for blocked in [&uncreated_app_dir, &app_child] {
        let err = store.add_root(&blocked.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("protected application directory"),
            "unexpected post-create err: {err}"
        );
    }
}

#[cfg(windows)]
#[test]
fn strip_verbatim_prefix_handles_lowercase_unc() {
    assert_eq!(
        strip_verbatim_prefix(Path::new(r"\\?\unc\Server\Share\Books")),
        PathBuf::from(r"\\Server\Share\Books")
    );
    assert_eq!(
        strip_verbatim_prefix(Path::new("//?/unc/Server/Share")),
        PathBuf::from("//Server/Share")
    );
}

#[test]
fn def_w2_056_unresolvable_protected_dir_fails_closed_and_disables_writes() {
    let tmp = TempDir::new("def-w2-056");
    let safe_dir = tmp.path.join("books");
    fs::create_dir_all(&safe_dir).unwrap();
    let config_file = tmp.path.join("trusted-workspaces.json");

    // 相对路径、空路径或根目录受保护条目绝不得被静默丢弃
    for invalid_protected in [
        PathBuf::new(),
        PathBuf::from("relative/app_data"),
        #[cfg(windows)]
        PathBuf::from(r"C:\"),
        #[cfg(not(windows))]
        PathBuf::from("/"),
    ] {
        assert!(
            TrustedWorkspacesStore::load_or_new_with_protected_dirs(
                config_file.clone(),
                vec![invalid_protected.clone()],
            )
            .is_err(),
            "load_or_new_with_protected_dirs must reject unresolvable protected dir {:?}",
            invalid_protected
        );

        let mem_store =
            TrustedWorkspacesStore::in_memory_with_protected_dirs(vec![invalid_protected]);
        assert!(mem_store.is_write_disabled());
        assert!(mem_store.get_roots().is_empty());
        let add_err = mem_store
            .add_root(&safe_dir.to_string_lossy())
            .expect_err("fail-closed store must refuse add_root");
        assert!(add_err.contains("locked fail-closed"));
        assert!(mem_store.remove_root(&safe_dir.to_string_lossy()).is_err());
        assert!(mem_store.is_path_trusted_or_child(&safe_dir).is_err());
        assert!(mem_store
            .is_path_or_existing_ancestor_trusted(&safe_dir)
            .is_err());
    }

    // app_data_dir 解析失败构造的显式 fail-closed 存储必须拒绝一切写/授权
    let locked = TrustedWorkspacesStore::in_memory_fail_closed("app_data_dir unavailable");
    assert!(locked.is_write_disabled());
    let err = locked
        .add_root(&safe_dir.to_string_lossy())
        .expect_err("in_memory_fail_closed must deny add_root");
    assert!(err.contains("app_data_dir unavailable"));
}

#[test]
fn coverage_trusted_workspaces_parser_sensitive_dirs_and_component_helpers() {
    // default_version via JSON missing `version`
    let parsed: TrustedWorkspacesFile = serde_json::from_str(r#"{"roots":[]}"#).unwrap();
    assert_eq!(parsed.version, TRUSTED_WORKSPACES_SCHEMA_VERSION);
    assert!(parsed.roots.is_empty());

    // normalize_components CurDir and ParentDir
    let cur = normalize_components(Path::new("a/./b")).unwrap();
    assert_eq!(
        cur,
        vec![
            NormComponent::Normal("a".to_string()),
            NormComponent::Normal("b".to_string()),
        ]
    );
    assert!(normalize_components(Path::new("a/../b")).is_err());

    // is_component_prefix_path (test helper)
    #[cfg(windows)]
    {
        assert!(
            is_component_prefix_path(Path::new(r"C:\work"), Path::new(r"C:\work\sub")).unwrap()
        );
        assert!(!is_component_prefix_path(Path::new(r"C:\work"), Path::new(r"C:\work2")).unwrap());
        assert!(is_component_prefix_path(Path::new(r"C:\"), Path::new(r"C:\work")).is_err());
        assert!(is_component_prefix_path(Path::new(r"C:\work"), Path::new(r"C:\")).is_err());
        assert_eq!(
            strip_verbatim_prefix(Path::new("//?/C:/Books")),
            PathBuf::from("C:/Books")
        );
    }
    #[cfg(not(windows))]
    {
        assert!(is_component_prefix_path(Path::new("/work"), Path::new("/work/sub")).unwrap());
        assert!(!is_component_prefix_path(Path::new("/work"), Path::new("/work2")).unwrap());
        assert!(is_component_prefix_path(Path::new("/"), Path::new("/work")).is_err());
        assert!(is_component_prefix_path(Path::new("/work"), Path::new("/")).is_err());
    }

    // sensitive credential dirs (.config/gh) and POSIX / Windows OS dirs
    let gh_comps = vec![
        NormComponent::Root,
        NormComponent::Normal("home".to_string()),
        NormComponent::Normal(".config".to_string()),
        NormComponent::Normal("gh".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&gh_comps, "/home/.config/gh").is_err());

    let win_sys_comps = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("windows".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_sys_comps, r"C:\Windows").is_err());

    for blocked in [
        vec![
            NormComponent::Root,
            NormComponent::Normal("etc".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("var".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("var".to_string()),
            NormComponent::Normal("log".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("private".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("private".to_string()),
            NormComponent::Normal("etc".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("private".to_string()),
            NormComponent::Normal("var".to_string()),
        ],
        vec![
            NormComponent::Root,
            NormComponent::Normal("private".to_string()),
            NormComponent::Normal("var".to_string()),
            NormComponent::Normal("db".to_string()),
        ],
    ] {
        assert!(assert_not_sensitive_system_or_credential_dir(&blocked, "/blocked").is_err());
    }

    let allowed_private_var_folders = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("folders".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(
        &allowed_private_var_folders,
        "/private/var/folders"
    )
    .is_ok());

    let allowed_var_tmp = vec![
        NormComponent::Root,
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("tmp".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&allowed_var_tmp, "/var/tmp").is_ok());
}

#[test]
fn coverage_trusted_workspaces_load_persist_dedup_remove_and_poison() {
    let tmp = TempDir::new("cov-load-persist");
    let root_a = tmp.path().join("root-a");
    let root_b = tmp.path().join("root-b");
    let vanished = tmp.path().join("vanished");
    let prot_dir = tmp.path().join("protected");
    let nested_prot = prot_dir.join("sub").join("deep");
    fs::create_dir_all(&root_a).unwrap();
    fs::create_dir_all(&root_b).unwrap();
    fs::create_dir_all(&prot_dir).unwrap();

    // Empty config path rejected
    assert!(TrustedWorkspacesStore::load_or_new(PathBuf::new()).is_err());

    // Directory as config path rejected (not a regular file)
    let dir_cfg = tmp.path().join("cfg-dir");
    fs::create_dir_all(&dir_cfg).unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(dir_cfg).is_err());

    // Empty/whitespace config file initializes empty
    let empty_cfg = tmp.path().join("empty.json");
    fs::write(&empty_cfg, "   \n\t ").unwrap();
    let empty_store = TrustedWorkspacesStore::load_or_new(empty_cfg).unwrap();
    assert!(empty_store.get_roots().is_empty());
    assert!(!empty_store.is_fail_closed());

    // Malformed JSON rejected
    let bad_cfg = tmp.path().join("bad.json");
    fs::write(&bad_cfg, "{not-json").unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(bad_cfg).is_err());

    // LegacyList JSON format + dedup + invalid + protected + non-existent root
    let legacy_cfg = tmp.path().join("legacy.json");
    let root_a_str = root_a.to_string_lossy().to_string();
    let vanished_str = vanished.to_string_lossy().to_string();
    let prot_str = prot_dir.to_string_lossy().to_string();
    let legacy_json = serde_json::to_string(&vec![
        "relative/invalid".to_string(),
        root_a_str.clone(),
        root_a_str.clone(),
        prot_str.clone(),
        vanished_str.clone(),
    ])
    .unwrap();
    fs::write(&legacy_cfg, legacy_json).unwrap();

    // Duplicate protected dirs normalized cleanly, including uncreated nested protected dir
    let store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
        legacy_cfg.clone(),
        vec![prot_dir.clone(), prot_dir.clone(), nested_prot],
    )
    .unwrap();
    assert!(!store.is_fail_closed());
    let loaded = store.get_roots();
    assert_eq!(loaded.len(), 2);

    // Matching vanished cold root skips it cleanly; matching root_a triggers deferred canonicalize write-back
    assert!(!store.is_path_trusted_or_child(&root_b).unwrap());
    assert!(store.is_path_trusted_or_child(&root_a).unwrap());

    // add_root replaces cold entry and persists; adding root_b persists new entry; adding duplicate is idempotent
    let after_a = store.add_root(&root_a_str).unwrap();
    assert_eq!(after_a.len(), 2);
    let after_b = store.add_root(&root_b.to_string_lossy()).unwrap();
    assert_eq!(after_b.len(), 3);
    let after_b_dup = store.add_root(&root_b.to_string_lossy()).unwrap();
    assert_eq!(after_b_dup, after_b);

    // remove_root removes existing root_b and cold vanished root; removing non-existent is a no-op
    let after_rm_b = store.remove_root(&root_b.to_string_lossy()).unwrap();
    assert_eq!(after_rm_b.len(), 2);
    let after_rm_vanished = store.remove_root(&vanished_str).unwrap();
    assert_eq!(after_rm_vanished.len(), 1);
    let after_rm_noop = store.remove_root(&root_b.to_string_lossy()).unwrap();
    assert_eq!(after_rm_noop, after_rm_vanished);

    // persist_roots error when parent path is a regular file
    let blocker = tmp.path().join("blocker-file");
    fs::write(&blocker, b"x").unwrap();
    let blocked_cfg_store = TrustedWorkspacesStore {
        config_path: Some(blocker.join("child.json")),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(blocked_cfg_store.add_root(&root_a_str).is_err());

    // is_path_or_existing_ancestor_trusted edge cases
    let regular_file = root_a.join("file.txt");
    fs::write(&regular_file, b"hi").unwrap();
    assert!(store
        .is_path_or_existing_ancestor_trusted(regular_file.join("nested"))
        .is_err());
    assert!(store.is_path_trusted_or_child(&regular_file).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(root_a.join("new/deep/book"))
        .unwrap());
    assert!(store
        .is_path_or_existing_ancestor_trusted(root_a.join(".ssh/config"))
        .is_err());
    assert!(!store
        .is_path_or_existing_ancestor_trusted(tmp.path().join("outside/new"))
        .unwrap());

    // normalized_project_key_for_compare & paths_refer_to_same_project
    assert!(!paths_refer_to_same_project(
        &root_a.to_string_lossy(),
        &vanished_str
    ));
    assert!(paths_refer_to_same_project(&vanished_str, &vanished_str));
    #[cfg(windows)]
    assert!(normalized_project_key_for_compare(r"C:\").is_err());
    #[cfg(not(windows))]
    assert!(normalized_project_key_for_compare("/").is_err());

    // lock_roots poison recovery
    let poisoned_store = TrustedWorkspacesStore::in_memory();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _g = poisoned_store.roots.lock().unwrap();
        panic!("poison roots mutex");
    }));
    assert!(poisoned_store.get_roots().is_empty());

    // is_memory_fail_closed alias
    let fc = TrustedWorkspacesStore::in_memory_fail_closed("broken");
    assert!(fc.is_fail_closed());

    // normalize_protected_dirs with non-existent path under a regular file ancestor
    let err_prot = resolve_protected_dir_components(&regular_file.join("sub"));
    // Either resolves syntactically or fails on ENOTDIR (Unix) - both are valid safe outcomes.
    let _ = err_prot;
}

#[test]
fn coverage_trusted_workspaces_cold_root_matching_protected_is_skipped() {
    let tmp = TempDir::new("cov-cold-prot");
    let prot = tmp.path().join("prot");
    fs::create_dir_all(&prot).unwrap();
    let store = TrustedWorkspacesStore {
        config_path: None,
        roots: Mutex::new(vec![CachedRootEntry {
            display: prot.to_string_lossy().to_string(),
            components: normalize_components(&prot).unwrap(),
            canonicalized: false,
        }]),
        protected_dirs: normalize_protected_dirs(std::slice::from_ref(&prot)).unwrap(),
        write_disabled_reason: None,
    };
    assert!(!store.is_path_trusted_or_child(&prot).unwrap());
}

#[cfg(unix)]
#[test]
fn coverage_trusted_workspaces_unix_symlinks_and_non_utf8() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("cov-unix");
    let real = tmp.path().join("real");
    let link = tmp.path().join("link");
    fs::create_dir_all(&real).unwrap();
    symlink(&real, &link).unwrap();

    let store = TrustedWorkspacesStore::in_memory();
    store.add_root(&real.to_string_lossy()).unwrap();

    assert!(store.is_path_trusted_or_child(&link).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(&link.join("child"))
        .is_err());

    let non_utf8 = Path::new(OsStr::from_bytes(b"/tmp/\xffinvalid"));
    assert!(store.is_path_trusted_or_child(non_utf8).is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(non_utf8)
        .is_err());

    let cfg_link = tmp.path().join("cfg-link.json");
    let real_cfg = tmp.path().join("real-cfg.json");
    fs::write(&real_cfg, r#"{"roots":[]}"#).unwrap();
    symlink(&real_cfg, &cfg_link).unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(cfg_link.clone()).is_err());
    let s = TrustedWorkspacesStore {
        config_path: Some(cfg_link),
        roots: Mutex::new(Vec::new()),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(s.add_root(&real.to_string_lossy()).is_err());
}

#[test]
fn w3b_trusted_workspaces_extra_branches_and_protected_cold_root() {
    let tmp = TempDir::new("w3b-extra");
    let outer = tmp.path().join("outer");
    let app_data = outer.join("app_data");
    let sibling_book = outer.join("safe_book");
    let another = tmp.path().join("another");
    fs::create_dir_all(&app_data).unwrap();
    fs::create_dir_all(&sibling_book).unwrap();
    fs::create_dir_all(&another).unwrap();

    // 1) assert_not_sensitive_system_or_credential_dir: Windows non-OS & POSIX /private/other, /var/other
    let win_ok = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("users".to_string()),
        NormComponent::Normal("niko".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_ok, r"C:\Users\niko").is_ok());
    let win_pd = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("programdata".to_string()),
    ];
    assert!(assert_not_sensitive_system_or_credential_dir(&win_pd, r"C:\ProgramData").is_err());
    for ok_posix in ["/private/other", "/private/var/other", "/var/other"] {
        let comps: Vec<NormComponent> = std::iter::once(NormComponent::Root)
            .chain(
                ok_posix
                    .split('/')
                    .filter(|s| !s.is_empty())
                    .map(|s| NormComponent::Normal(s.to_string())),
            )
            .collect();
        assert!(
            assert_not_sensitive_system_or_credential_dir(&comps, ok_posix).is_ok(),
            "expected {ok_posix} to be allowed"
        );
    }

    // 2) Windows verbatim relative path rejected after strip_verbatim_prefix
    #[cfg(windows)]
    {
        assert!(validate_basic_absolute_dir_syntax(r"\\?\rel\path").is_err());
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\Srv\Sh")),
            PathBuf::from(r"\\Srv\Sh")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("//?/UNC/Srv/Sh")),
            PathBuf::from("//Srv/Sh")
        );
    }

    // 3) matches_verified_roots: cold root encompasses protected dir while candidate is safe sibling
    let outer_comps = normalize_components(&outer).unwrap();
    let prot_keys = normalize_protected_dirs(std::slice::from_ref(&app_data)).unwrap();
    let cold_store = TrustedWorkspacesStore {
        config_path: None,
        roots: Mutex::new(vec![CachedRootEntry {
            display: outer.to_string_lossy().to_string(),
            components: outer_comps.clone(),
            canonicalized: false,
        }]),
        protected_dirs: prot_keys,
        write_disabled_reason: None,
    };
    assert!(!cold_store.is_path_trusted_or_child(&sibling_book).unwrap());

    // 4) add_root collapses duplicate matching entries and preserves unrelated entries
    let another_comps = normalize_components(&another).unwrap();
    let dup_store = TrustedWorkspacesStore {
        config_path: None,
        roots: Mutex::new(vec![
            CachedRootEntry {
                display: another.to_string_lossy().to_string(),
                components: another_comps.clone(),
                canonicalized: false,
            },
            CachedRootEntry {
                display: sibling_book.to_string_lossy().to_string(),
                components: normalize_components(&sibling_book).unwrap(),
                canonicalized: false,
            },
            CachedRootEntry {
                display: format!("{}/", another.to_string_lossy().replace('\\', "/")),
                components: another_comps,
                canonicalized: false,
            },
        ]),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    let collapsed = dup_store.add_root(&another.to_string_lossy()).unwrap();
    assert_eq!(collapsed.len(), 2);

    // 5) normalized_project_key_for_compare rejects existing regular file instead of NotFound fallback
    let file_path = tmp.path().join("plain.txt");
    fs::write(&file_path, b"hi").unwrap();
    assert!(normalized_project_key_for_compare(&file_path.to_string_lossy()).is_err());

    // 6) normalize_protected_dirs deduplicates case/slash alias on Windows
    #[cfg(windows)]
    {
        let upper_alias =
            PathBuf::from(app_data.to_string_lossy().to_uppercase().replace('\\', "/"));
        let keys = normalize_protected_dirs(&[app_data.clone(), upper_alias]).unwrap();
        assert!(!keys.is_empty());
    }

    // 7) remove_root matches canon_key when raw_key differs (pre-seeded canonical entry)
    let (_, canon_another_key) =
        canonicalize_existing_safe_dir(&another.to_string_lossy()).unwrap();
    let canon_store = TrustedWorkspacesStore {
        config_path: None,
        roots: Mutex::new(vec![CachedRootEntry {
            display: another.to_string_lossy().to_string(),
            components: canon_another_key,
            canonicalized: true,
        }]),
        protected_dirs: Vec::new(),
        write_disabled_reason: None,
    };
    assert!(canon_store
        .remove_root(&another.to_string_lossy())
        .unwrap()
        .is_empty());
}

#[cfg(unix)]
#[test]
fn w3b_trusted_workspaces_unix_enotdir_and_dangling_protected_dir() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("w3b-unix-extra");
    let regular = tmp.path().join("regular.txt");
    fs::write(&regular, b"x").unwrap();

    // Non-NotFound error (ENOTDIR) in canonicalize / symlink_metadata
    assert!(canonicalize_existing_safe_dir(&regular.join("child").to_string_lossy()).is_err());
    assert!(resolve_protected_dir_components(&regular.join("child")).is_err());
    assert!(TrustedWorkspacesStore::load_or_new(regular.join("cfg.json")).is_err());

    // Dangling symlink as protected dir: canonicalize -> NotFound, symlink_metadata -> Ok
    let missing_target = tmp.path().join("does-not-exist");
    let dangling = tmp.path().join("dangling-prot");
    symlink(&missing_target, &dangling).unwrap();
    let comps = resolve_protected_dir_components(&dangling).expect("dangling fallback");
    assert!(has_normal_component(&comps));

    // Symlinked parent alias registers raw stripped key in normalize_protected_dirs
    let real_parent = tmp.path().join("real-parent");
    let real_prot = real_parent.join("prot");
    fs::create_dir_all(&real_prot).unwrap();
    let alias_parent = tmp.path().join("alias-parent");
    symlink(&real_parent, &alias_parent).unwrap();
    let keys = normalize_protected_dirs(&[alias_parent.join("prot")]).unwrap();
    assert!(keys.len() >= 2);
}

#[test]
fn w3c_trusted_workspaces_corrupt_fail_closed_and_prefix_branches() {
    let tmp = TempDir::new("w3c-tw");
    let root = tmp.path();
    let ws = root.join("workspace");
    let prot = root.join("protected-internal");
    fs::create_dir_all(&ws).unwrap();
    fs::create_dir_all(&prot).unwrap();

    // CurDir normalization & component prefix check
    let ws_cur = ws.join(".").join("sub");
    let comps = normalize_components(&ws_cur).expect("curdir comps");
    assert!(!comps.is_empty());
    assert!(is_component_prefix_path(&ws, &ws_cur).unwrap());
    assert!(!is_component_prefix_path(&ws, &prot).unwrap());

    // Empty config path, directory-as-config-path, and corrupt JSON rejected cleanly
    assert!(
        TrustedWorkspacesStore::load_or_new_with_protected_dirs(PathBuf::new(), vec![]).is_err()
    );
    let dir_cfg = root.join("cfg-is-dir");
    fs::create_dir_all(&dir_cfg).unwrap();
    assert!(TrustedWorkspacesStore::load_or_new_with_protected_dirs(dir_cfg, vec![]).is_err());
    let corrupt_cfg = root.join("corrupt.json");
    fs::write(&corrupt_cfg, b"{not-json").unwrap();
    assert!(TrustedWorkspacesStore::load_or_new_with_protected_dirs(corrupt_cfg, vec![]).is_err());

    // Fail-closed in-memory store rejects mutations & trust checks
    let fc = TrustedWorkspacesStore::in_memory_fail_closed("test lock");
    assert!(fc.is_fail_closed());
    assert!(fc.add_root(&ws.to_string_lossy()).is_err());
    assert!(fc.remove_root(&ws.to_string_lossy()).is_err());
    assert!(fc.is_path_or_existing_ancestor_trusted(&ws).is_err());

    // Store with protected dir rejects credential/protected tails and non-existent tail fallback
    let valid_cfg = root.join("trusted.json");
    let store =
        TrustedWorkspacesStore::load_or_new_with_protected_dirs(valid_cfg, vec![prot.clone()])
            .expect("load store");
    store.add_root(&ws.to_string_lossy()).expect("add ws");
    assert!(store
        .is_path_or_existing_ancestor_trusted(ws.join(".ssh").join("future"))
        .is_err());
    assert!(store
        .is_path_or_existing_ancestor_trusted(prot.join("future"))
        .is_err());
    let prot_future =
        resolve_protected_dir_components(&prot.join("missing-child")).expect("missing tail");
    assert!(!prot_future.is_empty());

    // paths_refer_to_same_project rejects relative & traversal paths
    assert!(!paths_refer_to_same_project("relative/a", "relative/a"));
    assert!(!paths_refer_to_same_project(
        &ws.join("..").join("workspace").to_string_lossy(),
        &ws.to_string_lossy()
    ));

    // Persist fails cleanly when config path parent becomes a regular file
    let file_parent = root.join("parent-file");
    fs::write(&file_parent, b"x").unwrap();
    let bad_store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
        file_parent.join("cfg.json"),
        vec![],
    );
    #[cfg(unix)]
    assert!(bad_store.is_err());
    #[cfg(not(unix))]
    if let Ok(s) = bad_store {
        assert!(s.add_root(&ws.to_string_lossy()).is_err());
    }
}

#[cfg(unix)]
#[test]
fn w3c_trusted_workspaces_unix_symlink_ancestor_and_config_parent() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("w3c-tw-unix");
    let real = tmp.path().join("real-ws");
    fs::create_dir_all(&real).unwrap();
    let link = tmp.path().join("link-ws");
    symlink(&real, &link).unwrap();

    assert!(
        TrustedWorkspacesStore::load_or_new_with_protected_dirs(link.join("cfg.json"), vec![])
            .is_err()
    );

    let store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
        tmp.path().join("store.json"),
        vec![],
    )
    .expect("load");
    store.add_root(&real.to_string_lossy()).expect("add real");
    assert!(store
        .is_path_or_existing_ancestor_trusted(link.join("child"))
        .is_err());
    assert!(!paths_refer_to_same_project(
        &real.to_string_lossy(),
        &link.to_string_lossy()
    ));
}
