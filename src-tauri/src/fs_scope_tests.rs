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
            "nb-fs-scope-{prefix}-{}-{}",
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

fn assert_denied(res: Result<(), String>) {
    let err = res.expect_err("expected FS_SCOPE_DENIED");
    assert!(
        err.starts_with("FS_SCOPE_DENIED: "),
        "unexpected error format: {err}"
    );
}

#[test]
fn check_step1_rejects_empty_control_relative_and_traversal() {
    let tmp = TempDir::new("step1");
    let cfg = ScopeConfig {
        project_roots: vec![tmp.path().to_path_buf()],
        ..Default::default()
    };

    for bad in ["", "   ", "relative/file.md", "./here.md", "../escape.md"] {
        assert_denied(check(Path::new(bad), Access::Read, &cfg));
        assert_denied(check(Path::new(bad), Access::Write, &cfg));
    }

    let nul_path = format!("{}\\a\0b.md", tmp.path().display());
    let ctrl_path = format!("{}\\a\nb.md", tmp.path().display());
    let dotdot_escape = tmp.path().join("..").join("outside.md");
    let dotdot_nested = tmp.path().join("sub").join("..").join("ok.md");

    for bad_path in [
        PathBuf::from(nul_path),
        PathBuf::from(ctrl_path),
        dotdot_escape,
        dotdot_nested,
    ] {
        assert_denied(check(&bad_path, Access::Read, &cfg));
    }

    #[cfg(windows)]
    {
        let verbatim_dotdot = PathBuf::from(format!(r"\\?\{}\..\outside.md", tmp.path().display()));
        assert_denied(check(&verbatim_dotdot, Access::Read, &cfg));
        assert_denied(check(Path::new("C:relative.md"), Access::Read, &cfg));
        assert_denied(check(Path::new(r"\\.\C:\work\file.md"), Access::Read, &cfg));
    }
}

#[test]
fn check_step2_handles_case_slashes_prefix_boundaries_nonexistent_and_empty_cfg() {
    let tmp = TempDir::new("step2");
    let proj = tmp.path().join("Book");
    fs::create_dir_all(&proj).unwrap();

    let cfg = ScopeConfig {
        project_roots: vec![
            PathBuf::from(""),
            PathBuf::from(if cfg!(windows) { r"C:\" } else { "/" }),
            proj.clone(),
        ],
        user_assets_root: Some(PathBuf::from("")),
        readonly_roots: vec![PathBuf::from("")],
        grants: vec![Grant::DirSubtree(PathBuf::from(""))],
        deny_roots: vec![PathBuf::from("")],
    };

    let outside = tmp.path().join("Book-evil").join("secret.md");
    assert_denied(check(&outside, Access::Read, &cfg));
    let sibling = tmp.path().join("Book2").join("secret.md");
    assert_denied(check(&sibling, Access::Read, &cfg));

    let nested_new = proj.join("new_dir").join("sub").join("chapter1.md");
    assert!(check(&nested_new, Access::Write, &cfg).is_ok());

    #[cfg(windows)]
    {
        let slash_variant = PathBuf::from(nested_new.to_string_lossy().replace('\\', "/"));
        assert!(check(&slash_variant, Access::Read, &cfg).is_ok());

        let upper_variant = PathBuf::from(nested_new.to_string_lossy().to_uppercase());
        assert!(check(&upper_variant, Access::Write, &cfg).is_ok());

        let verbatim_variant = PathBuf::from(format!(r"\\?\{}", nested_new.display()));
        assert!(check(&verbatim_variant, Access::Read, &cfg).is_ok());

        let synthetic_root = PathBuf::from(r"C:\Users\Alice\MyBook");
        let synthetic_cfg = ScopeConfig {
            project_roots: vec![synthetic_root],
            ..Default::default()
        };
        assert!(check(
            Path::new("c:/users/alice/mybook/QM/ch1.md"),
            Access::Write,
            &synthetic_cfg
        )
        .is_ok());
        assert_denied(check(
            Path::new(r"C:\Users\Alice\MyBookEvil\QM\ch1.md"),
            Access::Read,
            &synthetic_cfg,
        ));
    }
}

#[test]
fn check_step2_rejects_symlink_and_junction_escapes() {
    let tmp = TempDir::new("symlink");
    let proj = tmp.path().join("proj");
    let outside = tmp.path().join("outside");
    let missing_outside = tmp.path().join("missing_outside");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let secret = outside.join("secret.txt");
    fs::write(&secret, "top secret").unwrap();

    let escape_link = proj.join("escape");
    assert!(
        create_dir_link(&escape_link, &outside),
        "must create directory junction/symlink for escape test"
    );
    let dangling_link = proj.join("dangling");
    assert!(
        create_dir_link(&dangling_link, &missing_outside),
        "must create dangling directory junction/symlink for escape test"
    );

    let cfg = ScopeConfig {
        project_roots: vec![proj.clone()],
        ..Default::default()
    };

    assert_denied(check(&escape_link.join("secret.txt"), Access::Read, &cfg));
    assert_denied(check(
        &escape_link.join("new_sub").join("pwn.txt"),
        Access::Write,
        &cfg,
    ));
    assert_denied(check(&dangling_link.join("pwn.txt"), Access::Write, &cfg));

    #[cfg(windows)]
    let suffixes: &[&str] = &["", "/", "\\", "/.", "\\."];
    #[cfg(not(windows))]
    let suffixes: &[&str] = &["", "/", "/."];
    for suffix in suffixes {
        let suffixed = PathBuf::from(format!("{}{suffix}", escape_link.display()));
        assert_denied(check(&suffixed, Access::Read, &cfg));
    }
}

#[test]
fn check_step3_and_step4_user_assets_and_deny_roots_precedence() {
    let tmp = TempDir::new("step34");
    let app_data = tmp.path().join("app_data");
    let app_config = tmp.path().join("app_config");
    let app_local = tmp.path().join("app_local");
    let user_assets = app_data.join(".niko-buddy").join("user-assets");
    fs::create_dir_all(&user_assets).unwrap();
    fs::create_dir_all(&app_config).unwrap();
    fs::create_dir_all(&app_local).unwrap();

    let cfg = ScopeConfig {
        project_roots: vec![app_local.clone()],
        user_assets_root: Some(user_assets.clone()),
        readonly_roots: vec![app_data.clone()],
        grants: vec![
            Grant::DirSubtree(app_data.clone()),
            Grant::SaveFile(app_data.join("app-state.json")),
            Grant::OpenFile(app_config.join("secret.json")),
        ],
        deny_roots: vec![app_data.clone(), app_config.clone(), app_local.clone()],
    };

    assert!(check(&user_assets.join("cover.png"), Access::Read, &cfg).is_ok());
    assert!(check(
        &user_assets.join("nested").join("bg.jpg"),
        Access::Write,
        &cfg
    )
    .is_ok());

    for blocked in [
        user_assets.join("trusted-workspaces.json"),
        user_assets.join("app-state.json"),
        user_assets.join("mcp-stdio-registry.json"),
        user_assets
            .join(".rust-internal")
            .join("mcp-stdio-registry.json"),
        user_assets.join("agent-gate-audit").join("audit.jsonl"),
        user_assets.join("agent-gate-halt").join("halt.json"),
    ] {
        assert_denied(check(&blocked, Access::Read, &cfg));
        assert_denied(check(&blocked, Access::Write, &cfg));
    }
    #[cfg(windows)]
    {
        assert_denied(check(
            &user_assets.join("app-state.json."),
            Access::Write,
            &cfg,
        ));
    }

    let spoof_assets = app_data
        .join(".niko-buddy")
        .join("user-assets-evil")
        .join("a.png");
    assert_denied(check(&spoof_assets, Access::Read, &cfg));

    for denied_path in [
        app_data.join("app-state.json"),
        app_data.join("trusted-workspaces.json"),
        app_data.join("other").join("data.bin"),
        app_config.join("secret.json"),
        app_config
            .join(".rust-internal")
            .join("mcp-stdio-registry.json"),
        app_local.join("cache.db"),
    ] {
        assert_denied(check(&denied_path, Access::Read, &cfg));
        assert_denied(check(&denied_path, Access::Write, &cfg));
    }

    // 无法规范化的非空 deny_root 必须 fail-closed 拒绝。
    let bad_deny_cfg = ScopeConfig {
        project_roots: vec![app_local],
        deny_roots: vec![PathBuf::from("relative/unresolvable")],
        ..Default::default()
    };
    assert_denied(check(
        &user_assets.join("cover.png"),
        Access::Read,
        &bad_deny_cfg,
    ));
}

#[test]
fn check_step5_step6_step7_grants_readonly_and_default_deny() {
    let tmp = TempDir::new("step567");
    let open_dir = tmp.path().join("imports");
    let save_dir = tmp.path().join("exports");
    let sub_dir = tmp.path().join("subtree");
    let ro_exec = tmp.path().join("bin");
    let ro_res = tmp.path().join("resources");
    let unlisted = tmp.path().join("unlisted");
    fs::create_dir_all(&open_dir).unwrap();
    fs::create_dir_all(&save_dir).unwrap();
    fs::create_dir_all(&sub_dir).unwrap();
    fs::create_dir_all(&ro_exec).unwrap();
    fs::create_dir_all(&ro_res).unwrap();
    fs::create_dir_all(&unlisted).unwrap();

    let open_file = open_dir.join("source.txt");
    let open_sibling = open_dir.join("other.txt");
    let save_file = save_dir.join("output.epub");
    let save_sibling = save_dir.join("other.epub");
    let sub_nested = sub_dir.join("nested").join("item.md");

    let cfg = ScopeConfig {
        grants: vec![
            Grant::OpenFile(open_file.clone()),
            Grant::SaveFile(save_file.clone()),
            Grant::DirSubtree(sub_dir.clone()),
        ],
        readonly_roots: vec![ro_exec.clone(), ro_res.clone()],
        ..Default::default()
    };

    assert!(check(&open_file, Access::Read, &cfg).is_ok());
    assert_denied(check(&open_file, Access::Write, &cfg));
    assert_denied(check(&open_sibling, Access::Read, &cfg));
    assert_denied(check(&open_dir, Access::Read, &cfg));

    assert!(check(&save_file, Access::Read, &cfg).is_ok());
    assert!(check(&save_file, Access::Write, &cfg).is_ok());
    assert_denied(check(&save_sibling, Access::Read, &cfg));
    assert_denied(check(&save_sibling, Access::Write, &cfg));
    assert_denied(check(&save_dir, Access::Read, &cfg));
    assert_denied(check(&save_dir, Access::Write, &cfg));
    assert_denied(check(&save_file.join("child"), Access::Write, &cfg));

    assert!(check(&sub_dir, Access::Read, &cfg).is_ok());
    assert!(check(&sub_nested, Access::Read, &cfg).is_ok());
    assert!(check(&sub_nested, Access::Write, &cfg).is_ok());
    assert_denied(check(tmp.path(), Access::Read, &cfg));

    assert!(check(&ro_exec.join("helper.exe"), Access::Read, &cfg).is_ok());
    assert!(check(&ro_res.join("pdfium.dll"), Access::Read, &cfg).is_ok());
    assert_denied(check(&ro_exec.join("helper.exe"), Access::Write, &cfg));
    assert_denied(check(&ro_res.join("pdfium.dll"), Access::Write, &cfg));

    assert_denied(check(&unlisted.join("file.md"), Access::Read, &cfg));
    assert_denied(check(&unlisted.join("file.md"), Access::Write, &cfg));
}

#[test]
fn validate_project_root_enforces_safety_and_app_dirs_boundaries() {
    let tmp = TempDir::new("validate");
    let valid_existing = tmp.path().join("MyNovel");
    let valid_uncreated = tmp.path().join("FutureNovel");
    fs::create_dir_all(&valid_existing).unwrap();
    assert!(validate_project_root_with_app_dirs(&valid_existing, None).is_ok());
    assert!(validate_project_root_with_app_dirs(&valid_uncreated, None).is_ok());

    for bad in ["", "   ", "relative/book", "./book", "../book"] {
        assert!(validate_project_root_with_app_dirs(Path::new(bad), None).is_err());
    }

    #[cfg(windows)]
    for bad in [
        r"C:\",
        "C:/",
        r"\\?\C:\",
        r"\\server\share",
        r"C:\Windows",
        r"C:\Windows\System32",
        r"C:\Program Files\MyBook",
        r"C:\Program Files (x86)\MyBook",
        r"C:\ProgramData\MyBook",
        r"C:\Users\alice\.ssh",
        r"C:\Users\alice\.gnupg\keys",
        r"C:\Users\alice\.aws",
        r"C:\Users\alice\.kube",
        r"C:\Users\alice\.gemini",
        r"C:\Users\alice\.config\gh",
    ] {
        assert!(
            validate_project_root_with_app_dirs(Path::new(bad), None).is_err(),
            "must reject {bad}"
        );
    }

    #[cfg(not(windows))]
    for bad in [
        "/",
        "/System",
        "/usr",
        "/usr/local",
        "/bin",
        "/sbin",
        "/etc",
        "/Library",
        "/var",
        "/private/etc",
        "/home/alice/.ssh",
        "/home/alice/.gnupg",
        "/home/alice/.aws",
        "/home/alice/.kube",
        "/home/alice/.gemini",
        "/home/alice/.config/gh",
    ] {
        assert!(
            validate_project_root_with_app_dirs(Path::new(bad), None).is_err(),
            "must reject {bad}"
        );
    }

    for home in home_dir_candidates() {
        if home.is_absolute() {
            assert!(
                validate_project_root_with_app_dirs(&home, None).is_err(),
                "must reject home dir itself: {}",
                home.display()
            );
            let docs = home.join("Documents");
            if !crate::agent_gate_policy::is_symlink_or_reparse_point(&docs) {
                assert!(
                    validate_project_root_with_app_dirs(&docs.join("NikoBuddySyntheticBook"), None)
                        .is_ok(),
                    "subdir under home should be allowed"
                );
            }
        }
    }

    let file_path = tmp.path().join("not_a_dir.txt");
    fs::write(&file_path, "hello").unwrap();
    assert!(validate_project_root_with_app_dirs(&file_path, None).is_err());

    let link_root = tmp.path().join("linked_root");
    assert!(create_dir_link(&link_root, &valid_existing));
    #[cfg(windows)]
    let suffixes: &[&str] = &["", "/", "\\", "/.", "\\."];
    #[cfg(not(windows))]
    let suffixes: &[&str] = &["", "/", "/."];
    for suffix in suffixes {
        let candidate = PathBuf::from(format!("{}{suffix}", link_root.display()));
        assert!(validate_project_root_with_app_dirs(&candidate, None).is_err());
    }
    assert!(validate_project_root_with_app_dirs(&link_root.join("child"), None).is_err());

    let app_root = tmp.path().join("AppRoot");
    let app_data = app_root.join("Data");
    let app_cfg = app_root.join("Config");
    let app_local = app_root.join("Local");
    let res_dir = app_root.join("Resources");
    let exe_dir = app_root.join("Bin");
    let dirs = AppDirs {
        app_data_dir: Some(app_data.clone()),
        app_config_dir: Some(app_cfg.clone()),
        app_local_data_dir: Some(app_local.clone()),
        resource_dir: Some(res_dir.clone()),
        executable_dir: Some(exe_dir.clone()),
        user_assets_root: Some(app_data.join(".niko-buddy").join("user-assets")),
    };
    for conflict in [
        app_root.clone(),
        app_data.clone(),
        app_data.join("MyBook"),
        app_cfg,
        app_local,
        res_dir,
        exe_dir,
    ] {
        assert!(
            validate_project_root_with_app_dirs(&conflict, Some(&dirs)).is_err(),
            "must reject AppDirs conflict {}",
            conflict.display()
        );
    }
    assert!(
        validate_project_root_with_app_dirs(&tmp.path().join("UserSiblingBook"), Some(&dirs))
            .is_ok()
    );

    // 空路径跳过与不可解析受保护目录 fail-closed。
    let empty_dirs = AppDirs {
        app_data_dir: Some(PathBuf::from("")),
        ..Default::default()
    };
    assert!(validate_project_root_with_app_dirs(&valid_existing, Some(&empty_dirs)).is_ok());

    let bad_dirs = AppDirs {
        app_config_dir: Some(PathBuf::from("relative/protected")),
        ..Default::default()
    };
    assert!(validate_project_root_with_app_dirs(&valid_existing, Some(&bad_dirs)).is_err());
}

#[test]
fn assert_not_os_system_dir_covers_posix_var_and_private_branches() {
    let mk = |parts: &[&str]| -> Vec<NormComponent> {
        let mut out = vec![NormComponent::Root];
        for p in parts {
            out.push(NormComponent::Normal((*p).to_string()));
        }
        out
    };

    for denied in [
        &["etc"][..],
        &["var"][..],
        &["var", "db"][..],
        &["private"][..],
        &["private", "etc"][..],
        &["private", "var"][..],
        &["private", "var", "db"][..],
    ] {
        let raw = PathBuf::from(format!("/{}", denied.join("/")));
        assert_denied(assert_not_os_system_dir(&mk(denied), &raw));
    }

    // 非受保护的 /var、/private 子目录允许通过系统目录检查。
    for allowed in [
        &["var", "my-books"][..],
        &["private", "tmp", "book"][..],
        &["private", "var", "folders"][..],
    ] {
        let raw = PathBuf::from(format!("/{}", allowed.join("/")));
        assert!(assert_not_os_system_dir(&mk(allowed), &raw).is_ok());
    }

    // 额外敏感凭据路径检查。
    for cred in [
        &["home", "alice", ".config", "gcloud"][..],
        &["home", "alice", ".config", "op"][..],
        &["home", "alice", ".docker"][..],
        &["home", "alice", ".azure"][..],
        &["home", "alice", ".git-credentials"][..],
        &["home", "alice", ".npmrc"][..],
    ] {
        let raw = PathBuf::from(format!("/{}", cred.join("/")));
        assert_denied(assert_not_credential_dir(&mk(cred), &raw));
    }
}

#[test]
fn runtime_helpers_enforce_validation_and_deduplication() {
    let tmp = TempDir::new("runtime");
    let proj = tmp.path().join("RuntimeProj");
    let file = tmp.path().join("sample.md");
    fs::create_dir_all(&proj).unwrap();
    fs::write(&file, "content").unwrap();

    let outside = if cfg!(windows) {
        PathBuf::from(r"C:\niko_buddy_nonexistent_outside_scope\secret.md")
    } else {
        PathBuf::from("/niko_buddy_nonexistent_outside_scope/secret.md")
    };
    assert_denied(assert_path(&outside, Access::Read));
    assert!(assert_path(&file, Access::Read).is_ok());

    assert!(register_project_root(Path::new(if cfg!(windows) { r"C:\" } else { "/" })).is_err());
    assert!(register_project_root(&proj).is_ok());
    assert!(register_project_root(&proj).is_ok());

    assert!(grant_open_file(&proj).is_err());
    assert!(grant_save_file(&proj).is_err());
    assert!(grant_dir_subtree(&file).is_err());
    assert!(grant_open_file(&file).is_ok());
    assert!(grant_save_file(&tmp.path().join("new_export.md")).is_ok());
    assert!(grant_dir_subtree(&proj).is_ok());

    // 符号链接目标与文件系统根均禁止作为 grant。
    let link_dir = tmp.path().join("grant_link");
    if create_dir_link(&link_dir, &proj) {
        assert_denied(grant_dir_subtree(&link_dir));
    }
    assert_denied(grant_open_file(Path::new(if cfg!(windows) {
        r"C:\"
    } else {
        "/"
    })));
}

#[test]
fn resolve_path_fails_closed_on_dangling_link_and_non_not_found_errors() {
    let tmp = TempDir::new("fail-closed");
    let proj = tmp.path().join("proj");
    fs::create_dir_all(&proj).unwrap();
    let cfg = ScopeConfig {
        project_roots: vec![proj.clone()],
        ..Default::default()
    };

    let dangling = proj.join("dangling_link");
    let missing_target = tmp.path().join("never_existed");
    assert!(create_dir_link(&dangling, &missing_target));
    assert!(resolve_path_and_components(&dangling).is_err());
    assert!(resolve_path_and_components(&dangling.join("sub").join("note.md")).is_err());
    assert_denied(check(&dangling.join("note.md"), Access::Read, &cfg));

    #[cfg(windows)]
    {
        let invalid_name_path = proj.join("bad<seg>").join("child.md");
        assert!(resolve_path_and_components(&invalid_name_path).is_err());
        assert_denied(check(&invalid_name_path, Access::Read, &cfg));
    }
    #[cfg(not(windows))]
    {
        let regular_file = proj.join("regular.txt");
        fs::write(&regular_file, "data").unwrap();
        let under_file = regular_file.join("child.md");
        assert!(resolve_path_and_components(&under_file).is_err());
        assert_denied(check(&under_file, Access::Read, &cfg));
    }
}

#[test]
fn blocks_git_directory_writes_and_unsafe_workspace_candidates() {
    let tmp = TempDir::new("git-defense");
    let proj = tmp.path().join("NovelProj");
    let assets = tmp.path().join("UserAssets");
    let protected_data = tmp.path().join("AppDataProtected");
    fs::create_dir_all(proj.join(".git").join("hooks")).unwrap();
    fs::create_dir_all(assets.join(".git")).unwrap();
    fs::create_dir_all(&protected_data).unwrap();

    let cfg = ScopeConfig {
        project_roots: vec![proj.clone()],
        user_assets_root: Some(assets.clone()),
        deny_roots: vec![protected_data.clone()],
        ..Default::default()
    };

    assert_denied(check(
        &proj.join(".git").join("config"),
        Access::Write,
        &cfg,
    ));
    assert_denied(check(
        &proj.join(".git").join("hooks").join("pre-commit"),
        Access::Write,
        &cfg,
    ));
    if cfg!(windows) {
        assert_denied(check(
            &proj.join(".git.").join("config"),
            Access::Write,
            &cfg,
        ));
    }
    assert_denied(check(&assets.join(".git").join("HEAD"), Access::Read, &cfg));
    assert!(check(&proj.join("chapters").join("ch1.md"), Access::Write, &cfg).is_ok());

    let override_dirs = AppDirs {
        app_data_dir: Some(protected_data.clone()),
        ..Default::default()
    };
    with_test_scope_override(true, Some(override_dirs), || {
        assert_denied(assert_safe_workspace_root_candidate(&proj.join(".git")));
        assert_denied(assert_safe_workspace_root_candidate(
            &tmp.path().join(".ssh"),
        ));
        assert_denied(assert_safe_workspace_root_candidate(&protected_data));
        let sys_root = if cfg!(windows) {
            PathBuf::from(r"C:\Windows")
        } else {
            PathBuf::from("/etc")
        };
        assert_denied(assert_safe_workspace_root_candidate(&sys_root));
        assert!(assert_safe_workspace_root_candidate(&proj).is_ok());
    });

    // Unresolvable deny_root 也必须阻断候选工作区。
    let bad_dirs = AppDirs {
        app_local_data_dir: Some(PathBuf::from("relative/unresolvable")),
        ..Default::default()
    };
    with_test_scope_override(true, Some(bad_dirs), || {
        assert_denied(assert_safe_workspace_root_candidate(&proj));
    });
}

#[derive(Default)]
struct ScopeVaultBackend {
    entries: std::sync::Mutex<Vec<(String, String)>>,
}

impl crate::credential_vault::VaultBackend for ScopeVaultBackend {
    fn set(&self, _service: &str, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|(a, _)| a != account);
        guard.push((account.to_string(), secret.to_string()));
        Ok(())
    }

    fn get(&self, _service: &str, account: &str) -> Result<Option<String>, String> {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .iter()
            .find(|(a, _)| a == account)
            .map(|(_, s)| s.clone()))
    }

    fn delete(&self, _service: &str, account: &str) -> Result<bool, String> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        guard.retain(|(a, _)| a != account);
        Ok(before != guard.len())
    }
}

struct LockTestCleanup<'a> {
    _lock_gate: crate::app_lock::TestLockGateGuard,
    _lock: tokio::sync::MutexGuard<'a, ()>,
}

impl Drop for LockTestCleanup<'_> {
    fn drop(&mut self) {
        crate::app_lock::__set_unlocked_for_test(false);
        crate::credential_vault::__set_test_backend(None);
    }
}

#[test]
fn assert_path_blocks_when_app_locked_and_allows_after_unlock() {
    let tmp = TempDir::new("app-lock-scope");
    let proj = tmp.path().join("NovelProj");
    fs::create_dir_all(proj.join("chapters")).unwrap();
    let chapter = proj.join("chapters").join("ch1.md");
    fs::write(&chapter, "content").unwrap();

    let _lock_guard = LockTestCleanup {
        _lock_gate: crate::app_lock::TestLockGateGuard::enable(),
        _lock: crate::credential_vault::vault_test_serial(),
    };
    crate::app_lock::__set_unlocked_for_test(false);
    crate::credential_vault::__set_test_backend(Some(std::sync::Arc::new(
        ScopeVaultBackend::default(),
    )));

    let override_dirs = AppDirs {
        ..Default::default()
    };
    with_test_scope_override(false, Some(override_dirs), || {
        let _proj_guard = register_project_root(&proj);

        assert!(assert_path(&chapter, Access::Read).is_ok());

        crate::credential_vault::vault_put_secret(
            crate::app_lock::APP_LOCK_KEY.to_string(),
            "stub-verifier".to_string(),
        )
        .unwrap();
        let err = assert_path(&chapter, Access::Read).expect_err("locked must fail");
        assert!(err.contains("[app_lock]"), "{err}");

        assert!(crate::credential_vault::vault_delete_secret(
            crate::app_lock::APP_LOCK_KEY.to_string()
        )
        .unwrap());
        crate::credential_vault::vault_put_secret(
            crate::app_lock::APP_LOCK_KEY.to_string(),
            "stub-verifier".to_string(),
        )
        .unwrap();

        crate::app_lock::__set_unlocked_for_test(true);
        assert!(assert_path(&chapter, Access::Read).is_ok());
    });
}

#[test]
fn global_trusted_store_fail_closed_blocks_writes_and_restores() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    struct StoreRestore(Option<Arc<TrustedWorkspacesStore>>);
    impl Drop for StoreRestore {
        fn drop(&mut self) {
            swap_global_trusted_store_for_test(self.0.take());
        }
    }

    let tmp = TempDir::new("trusted-fail-closed");
    let store_path = tmp.path().join("trusted-workspaces.json");
    fs::write(&store_path, "{ not-valid-json").unwrap();
    assert!(TrustedWorkspacesStore::load_or_new(store_path).is_err());
    let store = Arc::new(TrustedWorkspacesStore::in_memory_fail_closed(
        "corrupt store for test",
    ));
    assert!(store.is_fail_closed());

    let prev = swap_global_trusted_store_for_test(None);
    let _restore = StoreRestore(prev);
    assert!(!is_global_trusted_store_fail_closed());

    set_global_trusted_store(store);
    assert!(is_global_trusted_store_fail_closed());

    let target = tmp.path().join("out.md");
    assert!(assert_path(&target, Access::Read).is_ok());
    let err = assert_path(&target, Access::Write).expect_err("fail-closed must block write");
    assert!(err.contains("TRUSTED_WORKSPACES_FAIL_CLOSED"), "{err}");
}

#[test]
fn snapshot_handles_lazy_user_assets_and_unresolvable_deny_root_fail_closed() {
    let tmp = TempDir::new("snap-cache");
    let proj = tmp.path().join("NovelProj");
    fs::create_dir_all(&proj).unwrap();
    let proj_file = proj.join("chapter.md");
    fs::write(&proj_file, "hello").unwrap();

    assert!(resolve_user_assets(Path::new("")).is_none());

    let late_assets = tmp.path().join("late-user-assets");
    let app_dirs = AppDirs {
        user_assets_root: Some(late_assets.clone()),
        ..Default::default()
    };
    let mut state = ScopeState::default();
    state
        .project_roots
        .push(normalize_scope_entry(&proj).expect("project root"));

    let snap_before = build_scope_snapshot(&app_dirs, &state, false);
    assert!(snap_before
        .user_assets
        .as_ref()
        .is_some_and(|ua| !ua.resolved_existing));

    fs::create_dir_all(&late_assets).unwrap();
    let asset_file = late_assets.join("avatar.png");
    fs::write(&asset_file, b"png").unwrap();
    let blocked_truth = late_assets.join("trusted-workspaces.json");
    let blocked_publishers = late_assets.join("trusted-publishers.json");
    let proj_publishers = proj.join("trusted-publishers.json");
    assert!(check_with_snapshot(&asset_file, Access::Write, &snap_before).is_ok());
    assert!(check_with_snapshot(&blocked_truth, Access::Read, &snap_before).is_err());
    assert!(check_with_snapshot(&blocked_publishers, Access::Read, &snap_before).is_err());
    assert!(check_with_snapshot(&blocked_publishers, Access::Write, &snap_before).is_err());
    assert!(check_with_snapshot(&proj_publishers, Access::Write, &snap_before).is_err());

    let snap_after = build_scope_snapshot(&app_dirs, &state, false);
    assert!(snap_after
        .user_assets
        .as_ref()
        .is_some_and(|ua| ua.resolved_existing));
    assert!(check_with_snapshot(&asset_file, Access::Read, &snap_after).is_ok());

    let bad_dirs = AppDirs {
        app_data_dir: Some(PathBuf::from("relative/unresolvable/deny")),
        ..Default::default()
    };
    let bad_snap = build_scope_snapshot(&bad_dirs, &state, false);
    assert!(bad_snap
        .deny_roots
        .iter()
        .any(|d| matches!(d, ResolvedDenyRoot::Unresolvable(_))));
    assert!(check_with_snapshot(&proj_file, Access::Read, &bad_snap).is_err());
}

#[test]
fn snapshot_grants_cover_open_save_and_readonly_branches() {
    let tmp = TempDir::new("snap-grants");
    let ro = tmp.path().join("ro");
    let open_file = tmp.path().join("open.md");
    let save_file = tmp.path().join("save.md");
    fs::create_dir_all(&ro).unwrap();
    fs::write(&open_file, "o").unwrap();
    fs::write(&save_file, "s").unwrap();

    let mut state = ScopeState::default();
    state.grants.push(ResolvedGrant::OpenFile(
        normalize_scope_entry(&open_file).unwrap(),
    ));
    state.grants.push(ResolvedGrant::SaveFile(
        normalize_scope_entry(&save_file).unwrap(),
    ));
    let app_dirs = AppDirs {
        resource_dir: Some(ro.clone()),
        ..Default::default()
    };
    let snap = build_scope_snapshot(&app_dirs, &state, false);
    assert!(check_with_snapshot(&open_file, Access::Read, &snap).is_ok());
    assert!(check_with_snapshot(&open_file, Access::Write, &snap).is_err());
    assert!(check_with_snapshot(&save_file, Access::Write, &snap).is_ok());
    assert!(check_with_snapshot(&ro.join("a.bin"), Access::Read, &snap).is_ok());
    assert!(check_with_snapshot(&ro.join("a.bin"), Access::Write, &snap).is_err());
}

#[test]
fn wave3b_fs_scope_guards_cover_roots_credentials_os_dirs_and_grant_types() {
    // 1) is_exact_home_or_users_root: /users, /home, C:\Users
    assert!(is_exact_home_or_users_root(&[
        NormComponent::Root,
        NormComponent::Normal("users".to_string()),
    ]));
    assert!(is_exact_home_or_users_root(&[
        NormComponent::Root,
        NormComponent::Normal("home".to_string()),
    ]));
    assert!(is_exact_home_or_users_root(&[
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Users".to_string()),
    ]));

    // 2) assert_not_credential_dir: .config/gh, .config/gcloud, .config/op
    for sub in ["gh", "gcloud", "op"] {
        let comps = vec![
            NormComponent::Root,
            NormComponent::Normal("tmp".to_string()),
            NormComponent::Normal(".config".to_string()),
            NormComponent::Normal(sub.to_string()),
        ];
        assert!(assert_not_credential_dir(&comps, Path::new("/tmp/.config")).is_err());
    }

    // 3) assert_not_os_system_dir: Windows dir & SystemRoot/WINDIR env prefix
    let win_comps = vec![
        NormComponent::Prefix("c:".to_string()),
        NormComponent::Root,
        NormComponent::Normal("Windows".to_string()),
        NormComponent::Normal("System32".to_string()),
    ];
    assert!(assert_not_os_system_dir(&win_comps, Path::new("C:\\Windows\\System32")).is_err());

    let tmp = TempDir::new("wave3b-guards");
    let file_path = tmp.path().join("plain.txt");
    let dir_path = tmp.path().join("subdir");
    let missing_path = tmp.path().join("future.txt");
    let git_dir = tmp.path().join("repo").join(".git");
    fs::write(&file_path, "hi").unwrap();
    fs::create_dir_all(&dir_path).unwrap();
    fs::create_dir_all(&git_dir).unwrap();

    // 4) normalize_grant_target: mismatch File/Dir & missing NotFound allowed
    assert!(normalize_grant_target(&file_path, GrantTargetKind::Dir).is_err());
    assert!(normalize_grant_target(&dir_path, GrantTargetKind::File).is_err());
    assert!(normalize_grant_target(&missing_path, GrantTargetKind::File).is_ok());

    // 5) validate_project_root_with_app_dirs: traversal / file / valid dir
    let trav = tmp.path().join("repo").join("..").join("subdir");
    assert!(validate_project_root_with_app_dirs(&trav, None).is_err());
    assert!(validate_project_root_with_app_dirs(&file_path, None).is_err());
    assert!(validate_project_root_with_app_dirs(&dir_path, None).is_ok());

    // 6) assert_safe_workspace_root_candidate rejects .git & allows normal temp dir
    assert!(assert_safe_workspace_root_candidate(&git_dir).is_err());
    assert!(assert_safe_workspace_root_candidate(&dir_path).is_ok());
}

#[test]
fn wave3b_fs_scope_additional_branch_coverage() {
    let tmp = TempDir::new("wave3b-scope-extra");
    let file_a = tmp.path().join("a.md");
    let file_b = tmp.path().join("b.md");
    let sub = tmp.path().join("sub");
    fs::write(&file_a, "a").expect("write a");
    fs::write(&file_b, "b").expect("write b");
    fs::create_dir_all(&sub).expect("mkdir sub");

    // 1. check() with OpenFile(Write denied), SaveFile(sibling denied), and unresolvable deny_root
    let cfg_grants = ScopeConfig {
        grants: vec![
            Grant::OpenFile(file_a.clone()),
            Grant::SaveFile(file_b.clone()),
        ],
        ..Default::default()
    };
    assert!(check(&file_a, Access::Read, &cfg_grants).is_ok());
    assert!(check(&file_a, Access::Write, &cfg_grants).is_err());
    assert!(check(&file_b, Access::Write, &cfg_grants).is_ok());
    assert!(check(&sub.join("other.md"), Access::Write, &cfg_grants).is_err());

    let cfg_bad_deny = ScopeConfig {
        deny_roots: vec![PathBuf::from("relative/bad/deny")],
        project_roots: vec![tmp.path().to_path_buf()],
        ..Default::default()
    };
    assert!(check(&file_a, Access::Read, &cfg_bad_deny).is_err());

    // 2. assert_not_credential_dir allows .config/other
    let safe_cfg_comps = vec![
        NormComponent::Root,
        NormComponent::Normal("tmp".to_string()),
        NormComponent::Normal(".config".to_string()),
        NormComponent::Normal("niko-buddy".to_string()),
    ];
    assert!(
        assert_not_credential_dir(&safe_cfg_comps, Path::new("/tmp/.config/niko-buddy")).is_ok()
    );

    // 3. assert_not_os_system_dir allows /private/var/custom and rejects /private/var/db
    let private_var_custom = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("custom".to_string()),
    ];
    assert!(
        assert_not_os_system_dir(&private_var_custom, Path::new("/private/var/custom")).is_ok()
    );
    let private_var_db = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("var".to_string()),
        NormComponent::Normal("db".to_string()),
    ];
    assert!(assert_not_os_system_dir(&private_var_db, Path::new("/private/var/db")).is_err());
    let private_other = vec![
        NormComponent::Root,
        NormComponent::Normal("private".to_string()),
        NormComponent::Normal("custom".to_string()),
    ];
    assert!(assert_not_os_system_dir(&private_other, Path::new("/private/custom")).is_ok());

    // 4. validate_project_root_with_app_dirs handles CurDir, ParentDir, and app_dirs conflict
    let with_cur = sub.join(".").join("child");
    assert!(validate_project_root_with_app_dirs(&with_cur, None).is_ok());
    let with_parent = sub.join("..").join("sub");
    assert!(validate_project_root_with_app_dirs(&with_parent, None).is_err());
    let conflict_dirs = AppDirs {
        app_data_dir: Some(sub.clone()),
        ..Default::default()
    };
    assert!(validate_project_root_with_app_dirs(&sub, Some(&conflict_dirs)).is_err());

    // 5. grant_save_file deduplication
    let _serial = crate::tauri_test_harness::global_test_serial();
    let save_target = tmp.path().join("dedup-save.md");
    grant_save_file(&save_target).expect("first grant_save_file");
    grant_save_file(&save_target).expect("duplicate grant_save_file is idempotent ok");

    // 6. Unix ENOTDIR on normalize_grant_target & validate_project_root_with_app_dirs
    #[cfg(unix)]
    {
        let under_file = file_a.join("child");
        assert!(normalize_grant_target(&under_file, GrantTargetKind::File).is_err());
        assert!(validate_project_root_with_app_dirs(&under_file, None).is_err());
    }
}

#[test]
fn w3c_fs_scope_snapshot_grants_and_credential_branches() {
    let tmp = TempDir::new("w3c-snap");
    let root = tmp.path();
    let app_data = root.join("app-data");
    let ro_dir = root.join("ro-dir");
    let user_assets = root.join("user-assets");
    let missing_assets = root.join("missing-assets");
    let proj_dir = root.join("proj");
    let save_file = root.join("allowed-save.md");
    let other_file = root.join("other.md");
    for d in [&app_data, &ro_dir, &user_assets, &proj_dir] {
        fs::create_dir_all(d).expect("mkdir");
    }
    fs::write(&save_file, b"ok").expect("write save");
    fs::write(&other_file, b"no").expect("write other");

    // 1. resolve_user_assets falls back when path is root (no normal component)
    #[cfg(unix)]
    let root_path = Path::new("/");
    #[cfg(windows)]
    let root_path = Path::new(r"C:\");
    let root_ua = resolve_user_assets(root_path).expect("resolve root ua");
    assert!(!root_ua.resolved_existing);

    // 2. build_scope_snapshot skips empty deny dir & unresolvable readonly dir
    let dirs = AppDirs {
        app_data_dir: Some(PathBuf::from("")),
        app_config_dir: Some(app_data.clone()),
        app_local_data_dir: None,
        executable_dir: Some(ro_dir.clone()),
        resource_dir: Some(PathBuf::from("rel/resource")),
        user_assets_root: Some(user_assets.clone()),
    };
    let save_canon = fs::canonicalize(&save_file).expect("canon save");
    let state = ScopeState {
        project_roots: vec![],
        grants: vec![ResolvedGrant::SaveFile(
            normalize_components(&strip_verbatim_prefix(&save_canon)).expect("save comps"),
        )],
    };
    let snap = build_scope_snapshot(&dirs, &state, false);
    assert!(check_with_snapshot(&app_data.join("secret.db"), Access::Read, &snap).is_err());
    assert!(check_with_snapshot(&ro_dir.join("bin.dat"), Access::Read, &snap).is_ok());
    assert!(check_with_snapshot(&ro_dir.join("bin.dat"), Access::Write, &snap).is_err());
    assert!(check_with_snapshot(&save_file, Access::Write, &snap).is_ok());
    assert!(check_with_snapshot(&other_file, Access::Write, &snap).is_err());
    assert!(check_with_snapshot(&user_assets.join("note.md"), Access::Write, &snap).is_ok());
    assert!(check_with_snapshot(
        &user_assets.join("trusted-publishers.json"),
        Access::Write,
        &snap
    )
    .is_err());

    // 2b. ScopeConfig::grants skips unnormalizable relative OpenFile / SaveFile entries
    let rel_cfg = ScopeConfig {
        grants: vec![
            Grant::OpenFile(PathBuf::from("relative-open.md")),
            Grant::SaveFile(PathBuf::from("relative-save.md")),
        ],
        ..Default::default()
    };
    assert!(check(&other_file, Access::Read, &rel_cfg).is_err());
    assert!(check(&other_file, Access::Write, &rel_cfg).is_err());

    // 3. user_assets resolved_existing = false live normalization path
    let dirs_missing = AppDirs {
        user_assets_root: Some(missing_assets.clone()),
        ..Default::default()
    };
    let snap_missing = build_scope_snapshot(&dirs_missing, &ScopeState::default(), false);
    assert!(
        check_with_snapshot(&missing_assets.join("new.md"), Access::Write, &snap_missing).is_ok()
    );

    // 4. Credential dir checks (.config/other allowed; gh/gcloud/op rejected)
    let home_like = root.join("home");
    let cfg_dir = home_like.join(".config");
    let other_cfg = normalize_components(&cfg_dir.join("other")).expect("other cfg");
    assert!(assert_not_credential_dir(&other_cfg, &cfg_dir.join("other")).is_ok());
    for blocked in ["gh", "gcloud", "op"] {
        let p = cfg_dir.join(blocked);
        let comps = normalize_components(&p).expect("blocked cfg");
        assert!(assert_not_credential_dir(&comps, &p).is_err(), "{blocked}");
    }

    // 5. validate_project_root_with_app_dirs rejects user_assets_root parent/child
    let ua_dirs = AppDirs {
        user_assets_root: Some(user_assets.clone()),
        ..Default::default()
    };
    assert!(validate_project_root_with_app_dirs(&user_assets.join("sub"), Some(&ua_dirs)).is_err());
    assert!(validate_project_root_with_app_dirs(root, Some(&ua_dirs)).is_err());

    // 6. Exact home directory candidate rejected when set in environment
    #[cfg(unix)]
    let home_env = std::env::var_os("HOME");
    #[cfg(windows)]
    let home_env = std::env::var_os("USERPROFILE");
    if let Some(h) = home_env.map(PathBuf::from).filter(|p| p.is_absolute()) {
        assert!(validate_project_root_with_app_dirs(&h, None).is_err());
    }

    // 7. current_global_snapshot & with_test_scope_override instantiations
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _global = current_global_snapshot();
    with_test_scope_override(false, None, || {});
    let res: Result<(), String> = with_test_scope_override(false, None, || Ok(()));
    assert!(res.is_ok());
}

#[cfg(unix)]
#[test]
fn w3c_fs_scope_unix_symlinks_and_trailing_dot_security_name() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("w3c-unix");
    let real_dir = tmp.path().join("real-dir");
    let real_file = real_dir.join("real.md");
    fs::create_dir_all(&real_dir).expect("mkdir");
    fs::write(&real_file, b"hi").expect("write");

    let link_dir = tmp.path().join("link-dir");
    let link_file = tmp.path().join("link.md");
    symlink(&real_dir, &link_dir).expect("symlink dir");
    symlink(&real_file, &link_file).expect("symlink file");

    assert!(normalize_grant_target(&link_file, GrantTargetKind::File).is_err());
    assert!(normalize_grant_target(&link_dir, GrantTargetKind::Dir).is_err());
    assert!(validate_project_root_with_app_dirs(&link_dir, None).is_err());
    assert!(validate_project_root_with_app_dirs(&link_dir.join("nested"), None).is_err());

    // On Unix trailing dot is NOT stripped from filenames.
    let ua = tmp.path().join("ua");
    fs::create_dir_all(&ua).expect("mkdir ua");
    let dirs = AppDirs {
        user_assets_root: Some(ua.clone()),
        ..Default::default()
    };
    let snap = build_scope_snapshot(&dirs, &ScopeState::default(), false);
    assert!(check_with_snapshot(&ua.join("trusted-publishers.json."), Access::Read, &snap).is_ok());
}

#[test]
fn is_directory_explicitly_authorized_covers_relative_unregistered_and_granted_paths() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    assert!(!is_directory_explicitly_authorized(Path::new(
        "relative/dir"
    )));
    let tmp = TempDir::new("explicit-auth-check");
    let unauth = tmp.path().join("unauth-book");
    let granted = tmp.path().join("granted-book");
    fs::create_dir_all(&unauth).expect("mkdir unauth");
    fs::create_dir_all(&granted).expect("mkdir granted");
    assert!(!is_directory_explicitly_authorized(&unauth));
    grant_dir_subtree(&granted).expect("grant dir subtree");
    assert!(is_directory_explicitly_authorized(&granted));
}

#[test]
fn issue136_5b_deny_roots_precedence_and_blocked_security_names_in_user_assets() {
    let tmp = TempDir::new("issue136-5b");
    let app_data = tmp.path().join("app_data");
    let user_assets = app_data.join(".niko-buddy").join("user-assets");
    let nested_deny = user_assets.join("restricted");
    fs::create_dir_all(&nested_deny).unwrap();

    let cfg = ScopeConfig {
        user_assets_root: Some(user_assets.clone()),
        deny_roots: vec![app_data.clone(), nested_deny.clone()],
        ..Default::default()
    };

    // Normal user asset still allowed inside app_data/.niko-buddy/user-assets
    assert!(check(&user_assets.join("cover.png"), Access::Write, &cfg).is_ok());

    // Newly blocked security truth files inside user_assets_root (#136.5b)
    for blocked in [
        user_assets.join("air-gap.json"),
        user_assets.join("air-gap-mode.json"),
        user_assets.join(".device-salt-v2"),
    ] {
        assert_denied(check(&blocked, Access::Read, &cfg));
        assert_denied(check(&blocked, Access::Write, &cfg));
    }

    // Explicit deny_root nested inside user_assets_root takes strict precedence
    assert_denied(check(&nested_deny.join("secret.txt"), Access::Read, &cfg));
    assert_denied(check(&nested_deny.join("secret.txt"), Access::Write, &cfg));

    // Unresolvable deny_root fails closed EVEN when user_assets_root matches
    let bad_cfg = ScopeConfig {
        user_assets_root: Some(user_assets.clone()),
        deny_roots: vec![PathBuf::from("relative/unresolvable")],
        ..Default::default()
    };
    assert_denied(check(
        &user_assets.join("cover.png"),
        Access::Read,
        &bad_cfg,
    ));
}
