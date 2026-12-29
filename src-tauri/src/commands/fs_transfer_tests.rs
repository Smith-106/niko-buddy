// SPDX-License-Identifier: GPL-3.0-only

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let path =
            std::env::temp_dir().join(format!("nb-fst-{tag}-{}-{short_id}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn join(&self, rel: &str) -> PathBuf {
        self.path.join(rel)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct GateProject {
    root: PathBuf,
    _temp: TempDir,
}

impl GateProject {
    fn new(tag: &str) -> Self {
        let temp = TempDir::new(tag);
        fs::create_dir_all(temp.join("QM").join("chapters")).expect("create QM/chapters");
        fs::create_dir_all(temp.join("backups")).expect("create backups");
        fs::create_dir_all(temp.join("drafts")).expect("create drafts");
        fs::create_dir_all(temp.join(".novel").join("audit")).expect("create audit dir");
        let canonical = fs::canonicalize(temp.path()).unwrap_or_else(|_| temp.path().to_path_buf());
        let root = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canonical);
        crate::agent_gate::set_gate_project_root(root.clone());
        crate::agent_gate::__reset_state_for_test();
        Self { root, _temp: temp }
    }

    fn root(&self) -> &Path {
        &self.root
    }
}

impl Drop for GateProject {
    fn drop(&mut self) {
        crate::agent_gate::flush_gate_audit();
        crate::agent_gate::__reset_state_for_test();
    }
}

fn assert_no_staged_temps(dir: &Path) {
    let entries = fs::read_dir(dir).expect("read dir for staged temp check");
    for entry in entries {
        let name = entry.expect("dir entry").file_name();
        let name = name.to_string_lossy();
        assert!(
            !name.starts_with(".nb-write-"),
            "unexpected leftover staged temp file: {name}"
        );
    }
}

#[test]
fn is_hard_link_unsupported_error_classifies_kind_and_platform_codes() {
    assert!(is_hard_link_unsupported_error(&std::io::Error::new(
        ErrorKind::Unsupported,
        "unsupported",
    )));
    assert!(!is_hard_link_unsupported_error(&std::io::Error::new(
        ErrorKind::PermissionDenied,
        "denied",
    )));
    assert!(!is_hard_link_unsupported_error(&std::io::Error::new(
        ErrorKind::NotFound,
        "missing",
    )));

    #[cfg(windows)]
    {
        assert!(is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(1),
        ));
        assert!(is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(50),
        ));
        assert!(!is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(2),
        ));
        assert!(!is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(5),
        ));
    }

    #[cfg(target_os = "macos")]
    {
        for code in [45, 78, 31] {
            assert!(is_hard_link_unsupported_error(
                &std::io::Error::from_raw_os_error(code),
            ));
        }
        assert!(!is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(2),
        ));
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        for code in [95, 38, 31] {
            assert!(is_hard_link_unsupported_error(
                &std::io::Error::from_raw_os_error(code),
            ));
        }
        assert!(!is_hard_link_unsupported_error(
            &std::io::Error::from_raw_os_error(2),
        ));
    }
}

#[test]
fn is_windows_transient_delete_error_matches_platform_semantics() {
    #[cfg(windows)]
    {
        assert!(is_windows_transient_delete_error(
            &std::io::Error::from_raw_os_error(32),
        ));
        assert!(is_windows_transient_delete_error(
            &std::io::Error::from_raw_os_error(33),
        ));
        assert!(is_windows_transient_delete_error(&std::io::Error::new(
            ErrorKind::PermissionDenied,
            "denied",
        )));
        assert!(!is_windows_transient_delete_error(
            &std::io::Error::from_raw_os_error(2),
        ));
        assert!(!is_windows_transient_delete_error(&std::io::Error::new(
            ErrorKind::NotFound,
            "missing",
        )));
    }

    #[cfg(not(windows))]
    {
        assert!(!is_windows_transient_delete_error(
            &std::io::Error::from_raw_os_error(32),
        ));
        assert!(!is_windows_transient_delete_error(&std::io::Error::new(
            ErrorKind::PermissionDenied,
            "denied",
        )));
        assert!(!is_windows_transient_delete_error(&std::io::Error::new(
            ErrorKind::NotFound,
            "missing",
        )));
    }
}

#[test]
fn do_copy_file_handles_exclusive_overwrite_empty_and_binary_payloads() {
    let dir = TempDir::new("copy-ok");
    let src = dir.join("source.bin");
    let payload: [u8; 7] = [0x00, 0xff, 0x0a, 0x41, 0x80, 0xfe, 0x1b];
    fs::write(&src, payload).expect("write source");
    let src_str = src.to_string_lossy().into_owned();

    // exclusive = true：自动建嵌套父目录并复制完整二进制字节。
    let ex_dst = dir.join("nested").join("deep").join("exclusive.bin");
    let ex_dst_str = ex_dst.to_string_lossy().into_owned();
    do_copy_file(&src_str, &ex_dst_str, true).expect("exclusive copy should succeed");
    assert_eq!(fs::read(&ex_dst).expect("read exclusive dest"), payload);
    assert_no_staged_temps(ex_dst.parent().expect("parent"));

    // exclusive = true 目标已存在普通文件：返回 Ok 且不覆盖既有字节。
    fs::write(&src, b"updated-source").expect("update source");
    do_copy_file(&src_str, &ex_dst_str, true).expect("exclusive existing file is no-op");
    assert_eq!(
        fs::read(&ex_dst).expect("unchanged exclusive dest"),
        payload
    );

    // exclusive = false：覆盖已有文件。
    do_copy_file(&src_str, &ex_dst_str, false).expect("overwrite copy should succeed");
    assert_eq!(
        fs::read(&ex_dst).expect("read overwritten dest"),
        b"updated-source"
    );
    assert_no_staged_temps(ex_dst.parent().expect("parent"));

    // exclusive = false 新建空文件与嵌套父目录。
    let empty_src = dir.join("empty.bin");
    fs::write(&empty_src, b"").expect("write empty source");
    let empty_dst = dir.join("fresh").join("empty_copy.bin");
    do_copy_file(
        &empty_src.to_string_lossy(),
        &empty_dst.to_string_lossy(),
        false,
    )
    .expect("copy empty file");
    assert!(fs::read(&empty_dst).expect("read empty copy").is_empty());
    assert_no_staged_temps(empty_dst.parent().expect("parent"));
}

#[test]
fn do_copy_file_rejects_missing_dir_source_dir_dest_and_unsafe_paths() {
    let dir = TempDir::new("copy-err");
    let missing = dir.join("missing.bin");
    let uncreated_parent = dir.join("never-created");
    let dst_under_uncreated = uncreated_parent.join("out.bin");

    let err_ex = do_copy_file(
        &missing.to_string_lossy(),
        &dst_under_uncreated.to_string_lossy(),
        true,
    )
    .expect_err("missing source must fail in exclusive mode");
    assert!(err_ex.contains("Failed to read copy source"), "{err_ex}");
    assert!(!uncreated_parent.exists());

    let err_ow = do_copy_file(
        &missing.to_string_lossy(),
        &dst_under_uncreated.to_string_lossy(),
        false,
    )
    .expect_err("missing source must fail in overwrite mode");
    assert!(err_ow.contains("Failed to read copy source"), "{err_ow}");
    assert!(!uncreated_parent.exists());

    // 源为目录：Unix 上 open 成功并命中 is_dir 分支；Windows 上 open 直接失败。
    let src_dir = dir.join("src-dir");
    fs::create_dir_all(&src_dir).expect("create src dir");
    let copy_from_dir_dst = dir.join("from-dir.bin");
    let err_src_dir = do_copy_file(
        &src_dir.to_string_lossy(),
        &copy_from_dir_dst.to_string_lossy(),
        false,
    )
    .expect_err("directory source must be rejected");
    #[cfg(unix)]
    assert!(err_src_dir.contains("is a directory"), "{err_src_dir}");
    #[cfg(windows)]
    assert!(
        err_src_dir.contains("Failed to read copy source"),
        "{err_src_dir}"
    );
    assert!(!copy_from_dir_dst.exists());

    // 目标为目录：exclusive = true 与 exclusive = false 均须拒绝。
    let real_src = dir.join("real.txt");
    fs::write(&real_src, b"data").expect("write real src");
    let dst_dir = dir.join("dst-dir");
    fs::create_dir_all(&dst_dir).expect("create dst dir");

    let err_ex_dir = do_copy_file(
        &real_src.to_string_lossy(),
        &dst_dir.to_string_lossy(),
        true,
    )
    .expect_err("exclusive copy into existing dir must fail");
    assert!(err_ex_dir.contains("not a regular file"), "{err_ex_dir}");

    let err_ow_dir = do_copy_file(
        &real_src.to_string_lossy(),
        &dst_dir.to_string_lossy(),
        false,
    )
    .expect_err("overwrite copy onto existing dir must fail");
    assert!(!err_ow_dir.is_empty());

    // 非法路径与作用域越界拦截。
    assert!(do_copy_file("a\0b", &dst_under_uncreated.to_string_lossy(), false).is_err());
    assert!(do_copy_file(&real_src.to_string_lossy(), "bad/../escape.txt", false).is_err());

    let scoped_err = crate::fs_scope::with_test_scope_override(true, None, || {
        do_copy_file(
            &real_src.to_string_lossy(),
            &dir.join("blocked.txt").to_string_lossy(),
            false,
        )
    })
    .expect_err("strict scope must deny temp dir copy");
    assert!(!scoped_err.is_empty());

    // 无文件名的根路径目标必须被拒绝。
    let root_dest = if cfg!(windows) { r"C:\" } else { "/" };
    assert!(do_copy_file(&missing.to_string_lossy(), root_dest, false).is_err());
}

#[test]
fn do_copy_file_invalidates_rollback_tickets_in_both_modes() {
    let _serial = crate::agent_gate::gate_test_serial();
    let proj = GateProject::new("copy-ticket");
    let src = proj.root().join("backups").join("src.md");
    fs::write(&src, "new body").expect("write src");

    let ch = proj.root().join("QM").join("chapters").join("ch-ow.md");
    fs::write(&ch, "old body").expect("write ch");
    crate::agent_gate::register_creation_rollback_ticket(
        &physical_rollback_key(&ch),
        sha256_bytes(b"old body"),
    );

    do_copy_file(&src.to_string_lossy(), &ch.to_string_lossy(), false).expect("overwrite copy");
    assert_eq!(fs::read_to_string(&ch).expect("read ch"), "new body");

    let err_ow = do_delete_file_if_unchanged(&ch.to_string_lossy(), "new body")
        .expect_err("rollback ticket must be invalidated after overwrite copy");
    assert!(
        err_ow.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err_ow}"
    );

    let ch_ex = proj.root().join("QM").join("chapters").join("ch-ex.md");
    crate::agent_gate::register_creation_rollback_ticket(
        &physical_rollback_key(&ch_ex),
        sha256_bytes(b"new body"),
    );
    do_copy_file(&src.to_string_lossy(), &ch_ex.to_string_lossy(), true).expect("exclusive copy");
    assert_eq!(fs::read_to_string(&ch_ex).expect("read ch_ex"), "new body");
    let err_ex = do_delete_file_if_unchanged(&ch_ex.to_string_lossy(), "new body")
        .expect_err("rollback ticket must be invalidated after exclusive copy");
    assert!(
        err_ex.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err_ex}"
    );
}

#[test]
fn resolve_copy_dest_path_handles_existing_missing_and_unresolvable_paths() {
    let dir = TempDir::new("resolve-dest");
    let canon_dir = fs::canonicalize(dir.path()).expect("canonicalize temp dir");

    // 现存目录。
    assert_eq!(
        resolve_copy_dest_path(dir.path()).expect("resolve existing dir"),
        canon_dir
    );

    // 现存普通文件。
    let file = dir.join("existing.txt");
    fs::write(&file, "hi").expect("write file");
    assert_eq!(
        resolve_copy_dest_path(&file).expect("resolve existing file"),
        fs::canonicalize(&file).expect("canonicalize file")
    );

    // 单层缺失叶子与多层缺失后缀。
    let single_missing = dir.join("leaf.txt");
    assert_eq!(
        resolve_copy_dest_path(&single_missing).expect("resolve single missing"),
        canon_dir.join("leaf.txt")
    );
    let multi_missing = dir.join("a").join("b").join("c").join("d.md");
    assert_eq!(
        resolve_copy_dest_path(&multi_missing).expect("resolve nested missing"),
        canon_dir.join("a").join("b").join("c").join("d.md")
    );

    // 相对路径且完全无现存祖先：应命中无法解析错误分支。
    let unresolvable = Path::new("nb_nonexistent_rel_ancestor_987654321").join("leaf.md");
    let err = resolve_copy_dest_path(&unresolvable)
        .expect_err("unresolvable relative path must return Err");
    assert!(
        err.contains("Failed to resolve copy destination"),
        "unexpected error: {err}"
    );
}

#[cfg(unix)]
#[test]
fn resolve_copy_dest_path_rejects_symlinks_and_enotdir() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("resolve-unix");
    let real_target = dir.join("real");
    fs::create_dir_all(&real_target).expect("create real target");

    let link_dir = dir.join("link-dir");
    symlink(&real_target, &link_dir).expect("create dir symlink");

    let err_self = resolve_copy_dest_path(&link_dir).expect_err("symlink dest must fail");
    assert!(
        err_self.contains("Copy destination contains symlink or reparse point"),
        "{err_self}"
    );

    let err_anc =
        resolve_copy_dest_path(&link_dir.join("nested").join("leaf.txt")).expect_err("symlink anc");
    assert!(
        err_anc.contains("Copy destination contains symlink or reparse point"),
        "{err_anc}"
    );

    // 普通文件下再拼子路径在 Unix 触发 ENOTDIR，命中非 NotFound 检查错误分支。
    let regular_file = dir.join("regular.txt");
    fs::write(&regular_file, "x").expect("write regular file");
    let err_enotdir = resolve_copy_dest_path(&regular_file.join("child"))
        .expect_err("ENOTDIR path must fail inspection");
    assert!(
        err_enotdir.contains("Failed to inspect copy destination"),
        "{err_enotdir}"
    );
}

#[test]
fn do_copy_directory_copies_nested_tree_skips_hidden_and_overwrites() {
    let dir = TempDir::new("copy-dir-ok");
    let src = dir.join("src");
    fs::create_dir_all(src.join("a").join("b")).expect("create nested src");
    fs::create_dir_all(src.join("empty_sub")).expect("create empty sub");
    fs::create_dir_all(src.join(".hidden_dir")).expect("create hidden dir");

    fs::write(src.join("top.md"), "top-v1").expect("write top");
    fs::write(src.join("a").join("mid.txt"), "mid").expect("write mid");
    fs::write(src.join("a").join("b").join("deep.bin"), [1u8, 2, 3, 4]).expect("write deep");
    fs::write(src.join(".hidden.md"), "skip-file").expect("write hidden file");
    fs::write(src.join(".hidden_dir").join("inside.md"), "skip-dir").expect("write hidden dir");

    // 目标落到 QM 子目录，顺带覆盖 virtualize_project_storage_path 返回路径。
    let dst = dir.join("QM").join("copied");
    let mut copied = do_copy_directory(&src.to_string_lossy(), &dst.to_string_lossy())
        .expect("copy directory should succeed");
    copied.sort();

    assert_eq!(copied.len(), 3, "应仅复制 3 个非隐藏普通文件: {copied:?}");
    assert!(
        copied.iter().all(|p| p.contains("/wiki/copied/")),
        "QM 目标路径应虚拟化为 /wiki/: {copied:?}"
    );
    assert_eq!(fs::read_to_string(dst.join("top.md")).unwrap(), "top-v1");
    assert_eq!(
        fs::read_to_string(dst.join("a").join("mid.txt")).unwrap(),
        "mid"
    );
    assert_eq!(
        fs::read(dst.join("a").join("b").join("deep.bin")).unwrap(),
        [1u8, 2, 3, 4]
    );
    assert!(dst.join("empty_sub").is_dir(), "空子目录应被保留创建");
    assert!(!dst.join(".hidden.md").exists(), "隐藏文件不得被复制");
    assert!(!dst.join(".hidden_dir").exists(), "隐藏目录不得被复制");

    // 覆盖已有目标并保留目标独有文件。
    fs::write(dst.join("keep_existing.md"), "stay").expect("write keep_existing");
    fs::write(src.join("top.md"), "top-v2").expect("update top");
    let copied_again = do_copy_directory(&src.to_string_lossy(), &dst.to_string_lossy())
        .expect("second copy should overwrite cleanly");
    assert_eq!(copied_again.len(), 3);
    assert_eq!(fs::read_to_string(dst.join("top.md")).unwrap(), "top-v2");
    assert_eq!(
        fs::read_to_string(dst.join("keep_existing.md")).unwrap(),
        "stay"
    );
}

#[test]
fn do_copy_directory_rejects_invalid_sources_self_loop_and_max_depth() {
    let dir = TempDir::new("copy-dir-err");
    let missing = dir.join("missing-src");
    let dst = dir.join("dst");

    let err_missing = do_copy_directory(&missing.to_string_lossy(), &dst.to_string_lossy())
        .expect_err("missing source dir must fail");
    assert!(
        err_missing.contains("Failed to inspect source"),
        "{err_missing}"
    );

    let file_src = dir.join("not-a-dir.txt");
    fs::write(&file_src, "plain").expect("write file src");
    let err_not_dir = do_copy_directory(&file_src.to_string_lossy(), &dst.to_string_lossy())
        .expect_err("file source must fail copy_directory");
    assert!(err_not_dir.contains("is not a directory"), "{err_not_dir}");

    let real_src = dir.join("src");
    fs::create_dir_all(&real_src).expect("create real_src");
    let err_self = do_copy_directory(&real_src.to_string_lossy(), &real_src.to_string_lossy())
        .expect_err("copying dir onto itself must fail");
    assert!(err_self.contains("into itself"), "{err_self}");

    let err_nested = do_copy_directory(
        &real_src.to_string_lossy(),
        &real_src.join("sub").join("deep").to_string_lossy(),
    )
    .expect_err("copying dir into subdirectory must fail");
    assert!(err_nested.contains("into itself"), "{err_nested}");

    // 作用域拒绝。
    let err_scope = crate::fs_scope::with_test_scope_override(true, None, || {
        do_copy_directory(&real_src.to_string_lossy(), &dst.to_string_lossy())
    })
    .expect_err("strict scope must reject copy_directory");
    assert!(!err_scope.is_empty());

    // 超过 MAX_COPY_DIR_DEPTH (64) 必须报错（使用极短路径名，确保 Windows MAX_PATH 内安全建树）。
    let deep_root = TempDir::new("dp");
    let deep_src = deep_root.join("s");
    let mut cursor = deep_src.clone();
    for _ in 0..=MAX_COPY_DIR_DEPTH {
        cursor = cursor.join("d");
    }
    fs::create_dir_all(&cursor).expect("create deep nested source tree");
    let deep_dst = deep_root.join("t");
    let err_depth = do_copy_directory(&deep_src.to_string_lossy(), &deep_dst.to_string_lossy())
        .expect_err("exceeding MAX_COPY_DIR_DEPTH must fail");
    assert!(
        err_depth.contains("exceeded maximum depth"),
        "unexpected depth error: {err_depth}"
    );
}

#[cfg(unix)]
#[test]
fn do_copy_directory_handles_symlinks_in_source_and_dest() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("copy-dir-sym");
    let outside = dir.join("outside");
    fs::create_dir_all(&outside).expect("create outside");
    let outside_file = outside.join("secret.md");
    fs::write(&outside_file, "outside-secret").expect("write outside secret");

    // 1. 源目录本身是符号链接 -> 硬拒。
    let src_link = dir.join("src-link");
    symlink(&outside, &src_link).expect("symlink src");
    let err_src_link = do_copy_directory(
        &src_link.to_string_lossy(),
        &dir.join("out-1").to_string_lossy(),
    )
    .expect_err("symlink source dir must be rejected");
    assert!(
        err_src_link.contains("symlink or reparse point"),
        "{err_src_link}"
    );

    // 2. 源目录内部含文件符号链接与目录符号链接 -> 静默跳过，只复制普通文件。
    let src = dir.join("src");
    fs::create_dir_all(src.join("sub")).expect("create src/sub");
    fs::write(src.join("normal.md"), "normal").expect("write normal");
    fs::write(src.join("sub").join("child.md"), "child").expect("write child");
    symlink(&outside_file, src.join("file-link.md")).expect("symlink file in src");
    symlink(&outside, src.join("dir-link")).expect("symlink dir in src");

    let dst = dir.join("dst");
    let copied =
        do_copy_directory(&src.to_string_lossy(), &dst.to_string_lossy()).expect("copy with links");
    assert_eq!(copied.len(), 2);
    assert!(dst.join("normal.md").is_file());
    assert!(dst.join("sub").join("child.md").is_file());
    assert!(!dst.join("file-link.md").exists());
    assert!(!dst.join("dir-link").exists());

    // 3. 目标目录中存在符号链接子目录 -> 拒绝写入外部目录。
    let dst_sub_link = dir.join("dst-sub-link");
    fs::create_dir_all(&dst_sub_link).expect("create dst_sub_link");
    symlink(&outside, dst_sub_link.join("sub")).expect("symlink dest sub");
    let err_dst_sub = do_copy_directory(&src.to_string_lossy(), &dst_sub_link.to_string_lossy())
        .expect_err("symlink subdir in dest must be rejected");
    assert!(
        err_dst_sub.contains("symlink or reparse point"),
        "{err_dst_sub}"
    );
    assert!(!outside.join("child.md").exists());

    // 4. 目标目录中存在符号链接文件 -> 拒绝覆写外部文件。
    let dst_file_link = dir.join("dst-file-link");
    fs::create_dir_all(&dst_file_link).expect("create dst_file_link");
    symlink(&outside_file, dst_file_link.join("normal.md")).expect("symlink dest file");
    let err_dst_file = do_copy_directory(&src.to_string_lossy(), &dst_file_link.to_string_lossy())
        .expect_err("symlink file in dest must be rejected");
    assert!(
        err_dst_file.contains("symlink or reparse point"),
        "{err_dst_file}"
    );
    assert_eq!(fs::read_to_string(&outside_file).unwrap(), "outside-secret");
}

#[test]
fn check_target_not_symlink_or_reparse_handles_missing_file_and_dir() {
    let dir = TempDir::new("check-target");
    let missing = dir.join("absent.txt");
    assert!(check_target_not_symlink_or_reparse(&missing, "inspect")
        .expect("missing returns Ok(None)")
        .is_none());

    let file = dir.join("regular.txt");
    fs::write(&file, "ok").expect("write regular");
    let file_meta = check_target_not_symlink_or_reparse(&file, "inspect")
        .expect("regular file Ok")
        .expect("metadata present");
    assert!(file_meta.is_file());

    let sub = dir.join("subdir");
    fs::create_dir_all(&sub).expect("create subdir");
    let dir_meta = check_target_not_symlink_or_reparse(&sub, "inspect")
        .expect("dir Ok")
        .expect("metadata present");
    assert!(dir_meta.is_dir());
}

#[cfg(unix)]
#[test]
fn check_target_not_symlink_or_reparse_rejects_symlinks_and_enotdir() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("check-target-unix");
    let real_file = dir.join("real.txt");
    fs::write(&real_file, "ok").expect("write real file");
    let real_dir = dir.join("real_dir");
    fs::create_dir_all(&real_dir).expect("create real dir");

    let file_link = dir.join("file_link");
    symlink(&real_file, &file_link).expect("create file symlink");
    let err_file = check_target_not_symlink_or_reparse(&file_link, "overwrite")
        .expect_err("file symlink must fail");
    assert!(
        err_file.contains("Refusing to overwrite symlink or reparse point"),
        "{err_file}"
    );

    // 末尾带 `/.` 的目录符号链接仍须先剥离尾部遍历段再拒绝。
    let dir_link = dir.join("dir_link");
    symlink(&real_dir, &dir_link).expect("create dir symlink");
    let err_dir_dot = check_target_not_symlink_or_reparse(&dir_link.join("."), "delete")
        .expect_err("dir symlink with trailing dot must fail");
    assert!(
        err_dir_dot.contains("Refusing to delete symlink or reparse point"),
        "{err_dir_dot}"
    );

    let dangling = dir.join("dangling");
    symlink(dir.join("nowhere"), &dangling).expect("create dangling symlink");
    let err_dangling = check_target_not_symlink_or_reparse(&dangling, "delete")
        .expect_err("dangling symlink must fail");
    assert!(
        err_dangling.contains("Refusing to delete symlink or reparse point"),
        "{err_dangling}"
    );

    let err_enotdir = check_target_not_symlink_or_reparse(&real_file.join("child"), "inspect")
        .expect_err("ENOTDIR must return Failed to inspect");
    assert!(err_enotdir.contains("Failed to inspect"), "{err_enotdir}");
}

#[test]
fn delete_path_locked_with_retries_covers_file_dir_missing_and_guards() {
    let dir = TempDir::new("del-locked");

    // 删除普通文件（Path 锁路径）。
    let file = dir.join("single.txt");
    fs::write(&file, "bye").expect("write file");
    delete_path_locked_with_retries(&file, &file.to_string_lossy()).expect("delete file");
    assert!(!file.exists());

    // 删除嵌套目录（Global 锁路径）。
    let nested = dir.join("tree");
    fs::create_dir_all(nested.join("a").join("b")).expect("create tree");
    fs::write(nested.join("a").join("b").join("leaf.md"), "leaf").expect("write leaf");
    delete_path_locked_with_retries(&nested, &nested.to_string_lossy()).expect("delete dir");
    assert!(!nested.exists());

    // 删除不存在文件 -> attempt 0 返回 Failed to delete file。
    let missing = dir.join("never-existed.txt");
    let err_missing = delete_path_locked_with_retries(&missing, &missing.to_string_lossy())
        .expect_err("missing target must fail");
    assert!(
        err_missing.starts_with("Failed to delete file "),
        "{err_missing}"
    );

    // 路径遍历拒绝。
    let traversal = dir.join("..").join("escape.txt");
    assert!(delete_path_locked_with_retries(&traversal, "escape").is_err());

    // 作用域拒绝。
    let guarded = dir.join("guarded.txt");
    fs::write(&guarded, "keep").expect("write guarded");
    let err_scope = crate::fs_scope::with_test_scope_override(true, None, || {
        delete_path_locked_with_retries(&guarded, &guarded.to_string_lossy())
    })
    .expect_err("strict scope must deny delete");
    assert!(!err_scope.is_empty());
    assert!(guarded.exists());
}

#[cfg(unix)]
#[test]
fn delete_path_locked_with_retries_rejects_symlink_and_readonly_parent() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct RestorePerm {
        dir: PathBuf,
    }
    impl Drop for RestorePerm {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o755));
        }
    }

    let dir = TempDir::new("del-locked-unix");
    let target = dir.join("real.txt");
    fs::write(&target, "intact").expect("write real");
    let link = dir.join("sym.txt");
    symlink(&target, &link).expect("create symlink");

    let err_sym = delete_path_locked_with_retries(&link, &link.to_string_lossy())
        .expect_err("symlink deletion must be refused");
    assert!(err_sym.contains("symlink or reparse point"), "{err_sym}");
    assert_eq!(fs::read_to_string(&target).unwrap(), "intact");

    // 只读父目录触发非瞬态删除失败（root 用户绕过 DAC 时自动跳过断言，确保容器内不误报）。
    let ro_dir = dir.join("readonly_parent");
    fs::create_dir_all(&ro_dir).expect("create ro_dir");
    let stuck = ro_dir.join("stuck.txt");
    fs::write(&stuck, "locked").expect("write stuck");
    let _restore = RestorePerm {
        dir: ro_dir.clone(),
    };
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    if fs::File::create(ro_dir.join("probe.txt")).is_err() {
        let err_ro = delete_path_locked_with_retries(&stuck, &stuck.to_string_lossy())
            .expect_err("non-root delete inside 0555 dir must fail");
        assert!(err_ro.contains("Failed to delete file"), "{err_ro}");
        assert!(stuck.exists());
    }
}

#[test]
fn do_delete_file_enforces_gate_and_deletes_rebuildable_files_and_dirs() {
    let _serial = crate::agent_gate::gate_test_serial();
    let proj = GateProject::new("do-del");

    // DerivedRebuildable（backups/ 下）允许直接删除普通文件与目录。
    let allowed_file = proj.root().join("backups").join("old.txt");
    fs::write(&allowed_file, "disposable").expect("write allowed file");
    do_delete_file(&allowed_file.to_string_lossy()).expect("delete allowed file");
    assert!(!allowed_file.exists());

    let allowed_dir = proj.root().join("backups").join("old-bundle");
    fs::create_dir_all(allowed_dir.join("nested")).expect("create allowed dir");
    fs::write(allowed_dir.join("nested").join("item.json"), "{}").expect("write bundle item");
    do_delete_file(&allowed_dir.to_string_lossy()).expect("delete allowed dir");
    assert!(!allowed_dir.exists());

    // DerivedRebuildable 下缺失文件通过 gate 后在删除阶段报错。
    let missing = proj.root().join("backups").join("missing.txt");
    let err_missing =
        do_delete_file(&missing.to_string_lossy()).expect_err("missing allowed file must error");
    assert!(
        err_missing.starts_with("Failed to delete file "),
        "{err_missing}"
    );

    // Protected 真源（QM/chapters/）硬拒。
    let protected = proj.root().join("QM").join("chapters").join("ch1.md");
    fs::write(&protected, "canon").expect("write protected");
    let err_protected = do_delete_file(&protected.to_string_lossy())
        .expect_err("protected path must be denied by gate");
    assert!(
        err_protected.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err_protected}"
    );
    assert!(protected.exists());

    // Irreversible 路径（drafts/）需要人工确认（!may_proceed()）并被拦截。
    let irreversible = proj.root().join("drafts").join("note.md");
    fs::write(&irreversible, "draft").expect("write draft");
    let err_irrev = do_delete_file(&irreversible.to_string_lossy())
        .expect_err("irreversible path must not proceed without grant");
    assert!(!err_irrev.is_empty());
    assert!(irreversible.exists());

    // 非法路径拒绝。
    assert!(do_delete_file("bad/../escape.md").is_err());
}

#[test]
fn do_delete_file_if_unchanged_verifies_ticket_and_content_integrity() {
    let _serial = crate::agent_gate::gate_test_serial();
    let proj = GateProject::new("do-del-unchanged");

    // 1. 受保护路径持有精确内容凭据且磁盘内容一致 -> 成功删除。
    let ch1 = proj.root().join("QM").join("chapters").join("ch1.md");
    fs::write(&ch1, "exact-v1").expect("write ch1");
    crate::agent_gate::register_creation_rollback_ticket(
        &physical_rollback_key(&ch1),
        sha256_bytes(b"exact-v1"),
    );
    do_delete_file_if_unchanged(&ch1.to_string_lossy(), "exact-v1")
        .expect("matching ticket and disk bytes must delete");
    assert!(!ch1.exists());

    // 2. 凭据匹配 expected，但磁盘文件已被外部篡改 -> gate 放行后由内容比对拒绝并保留篡改内容。
    let ch2 = proj.root().join("QM").join("chapters").join("ch2.md");
    fs::write(&ch2, "expected-v1").expect("write ch2");
    crate::agent_gate::register_creation_rollback_ticket(
        &physical_rollback_key(&ch2),
        sha256_bytes(b"expected-v1"),
    );
    fs::write(&ch2, "externally-edited").expect("mutate ch2 on disk");
    let err_changed = do_delete_file_if_unchanged(&ch2.to_string_lossy(), "expected-v1")
        .expect_err("changed on-disk content must be left untouched");
    assert!(
        err_changed.contains("target changed after commit"),
        "{err_changed}"
    );
    assert_eq!(fs::read_to_string(&ch2).unwrap(), "externally-edited");

    // 3. 无凭据的受保护路径 -> GATE_DENIED。
    let err_no_ticket = do_delete_file_if_unchanged(&ch2.to_string_lossy(), "externally-edited")
        .expect_err("missing ticket on protected path must fail");
    assert!(
        err_no_ticket.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "{err_no_ticket}"
    );

    // 4. DerivedRebuildable 路径回落标准 gate 放行：内容一致删、内容不一致拒删。
    let derived = proj.root().join("backups").join("cache.txt");
    fs::write(&derived, "cached").expect("write derived");
    let err_mismatch = do_delete_file_if_unchanged(&derived.to_string_lossy(), "other")
        .expect_err("mismatched content on derived path must fail");
    assert!(err_mismatch.contains("target changed"), "{err_mismatch}");
    assert!(derived.exists());

    do_delete_file_if_unchanged(&derived.to_string_lossy(), "cached")
        .expect("matching derived path should delete");
    assert!(!derived.exists());

    // 5. 非法路径拦截。
    assert!(do_delete_file_if_unchanged("a\0b", "x").is_err());
}

#[test]
fn remove_regular_file_if_unchanged_covers_match_mismatch_missing_and_dir() {
    let dir = TempDir::new("rm-unchanged");

    // 缺失文件返回 Ok(())（幂等）。
    let missing = dir.join("absent.md");
    remove_regular_file_if_unchanged(&missing, b"anything").expect("missing file is idempotent Ok");

    // 空文件与二进制内容匹配删除。
    let empty_file = dir.join("empty.bin");
    fs::write(&empty_file, b"").expect("write empty");
    remove_regular_file_if_unchanged(&empty_file, b"").expect("remove empty file");
    assert!(!empty_file.exists());

    let bin_file = dir.join("bin.dat");
    let bytes = [0u8, 1, 2, 255, 128];
    fs::write(&bin_file, bytes).expect("write bin");
    remove_regular_file_if_unchanged(&bin_file, &bytes).expect("remove matching bin");
    assert!(!bin_file.exists());

    // 等长不同字节与超长内容均拒删并保留原文件。
    let diff_file = dir.join("diff.txt");
    fs::write(&diff_file, b"abcd").expect("write diff");
    let err_same_len = remove_regular_file_if_unchanged(&diff_file, b"abce")
        .expect_err("same-len mismatch must fail");
    assert!(
        err_same_len.contains("target changed after commit"),
        "{err_same_len}"
    );
    assert_eq!(fs::read(&diff_file).unwrap(), b"abcd");

    fs::write(&diff_file, b"abcdef").expect("write longer");
    let err_longer = remove_regular_file_if_unchanged(&diff_file, b"abc")
        .expect_err("longer file mismatch must fail");
    assert!(
        err_longer.contains("target changed after commit"),
        "{err_longer}"
    );
    assert_eq!(fs::read(&diff_file).unwrap(), b"abcdef");

    // 目标为目录时拒删。
    let subdir = dir.join("a-dir");
    fs::create_dir_all(&subdir).expect("create subdir");
    let err_dir =
        remove_regular_file_if_unchanged(&subdir, b"").expect_err("directory must not be removed");
    #[cfg(unix)]
    assert!(err_dir.contains("not a regular file"), "{err_dir}");
    #[cfg(windows)]
    assert!(
        err_dir.contains("Could not open rollback target")
            || err_dir.contains("not a regular file"),
        "{err_dir}"
    );
    assert!(subdir.is_dir());
}

#[cfg(unix)]
#[test]
fn remove_regular_file_if_unchanged_rejects_symlink_and_enotdir() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("rm-unchanged-unix");
    let real = dir.join("real.txt");
    fs::write(&real, b"same-content").expect("write real");
    let link = dir.join("link.txt");
    symlink(&real, &link).expect("create symlink");

    let err_link = remove_regular_file_if_unchanged(&link, b"same-content")
        .expect_err("symlink must be rejected as non-regular file");
    assert!(err_link.contains("not a regular file"), "{err_link}");
    assert!(fs::symlink_metadata(&link).is_ok());
    assert_eq!(fs::read(&real).unwrap(), b"same-content");

    let err_enotdir = remove_regular_file_if_unchanged(&real.join("child"), b"x")
        .expect_err("ENOTDIR must propagate metadata error");
    assert!(!err_enotdir.is_empty());
}

#[test]
fn verify_rollback_target_removed_covers_missing_existing_and_unix_error() {
    let dir = TempDir::new("verify-removed");
    let missing = dir.join("gone.txt");
    verify_rollback_target_removed(&missing).expect("missing file verifies as removed");

    let existing = dir.join("still-here.txt");
    fs::write(&existing, "present").expect("write existing");
    let err_exists = verify_rollback_target_removed(&existing)
        .expect_err("existing file must fail verification");
    assert!(
        err_exists.contains("still exists after guarded removal"),
        "{err_exists}"
    );

    #[cfg(unix)]
    {
        let err_enotdir = verify_rollback_target_removed(&existing.join("child"))
            .expect_err("ENOTDIR must fail verification");
        assert!(
            err_enotdir.contains("Could not verify removal of"),
            "{err_enotdir}"
        );
    }
}

#[test]
fn wave2a_copy_and_delete_edge_branches() {
    let dir = TempDir::new("wave2a-transfer");
    let src_file = dir.join("src.txt");
    fs::write(&src_file, "alpha").expect("write src");

    // 1) copy_file: 源为目录 / 源缺失 / exclusive 目标已存在普通文件 / exclusive 目标是目录 / overwrite 父路径是文件。
    let src_dir = dir.join("src_dir");
    fs::create_dir_all(&src_dir).expect("mkdir src_dir");
    let dir_err = do_copy_file(
        &src_dir.to_string_lossy(),
        &dir.join("out.txt").to_string_lossy(),
        false,
    )
    .expect_err("copying dir as file must fail");
    #[cfg(unix)]
    assert!(dir_err.contains("is a directory"), "{dir_err}");
    #[cfg(windows)]
    assert!(
        dir_err.contains("is a directory") || dir_err.contains("Failed to read copy source"),
        "{dir_err}"
    );

    assert!(do_copy_file(
        &dir.join("missing.txt").to_string_lossy(),
        &dir.join("out.txt").to_string_lossy(),
        false
    )
    .expect_err("missing src must fail")
    .contains("Failed to read copy source"));

    let existing_dest = dir.join("existing.txt");
    fs::write(&existing_dest, "keep").expect("write existing");
    do_copy_file(
        &src_file.to_string_lossy(),
        &existing_dest.to_string_lossy(),
        true,
    )
    .expect("exclusive copy to existing file should succeed as no-op");
    assert_eq!(fs::read_to_string(&existing_dest).unwrap(), "keep");

    let dest_dir = dir.join("dest_is_dir");
    fs::create_dir_all(&dest_dir).expect("mkdir dest_is_dir");
    assert!(do_copy_file(
        &src_file.to_string_lossy(),
        &dest_dir.to_string_lossy(),
        true
    )
    .expect_err("exclusive copy to dir must fail")
    .contains("not a regular file"));

    let file_as_parent = dir.join("blocker");
    fs::write(&file_as_parent, "x").expect("write blocker");
    let under_blocker = file_as_parent.join("child.txt");
    let err_overwrite_parent = do_copy_file(
        &src_file.to_string_lossy(),
        &under_blocker.to_string_lossy(),
        false,
    )
    .expect_err("overwrite under file must fail");
    assert!(!err_overwrite_parent.is_empty());
    let err_excl_parent = do_copy_file(
        &src_file.to_string_lossy(),
        &under_blocker.to_string_lossy(),
        true,
    )
    .expect_err("exclusive under file must fail");
    assert!(!err_excl_parent.is_empty());

    // 2) copy_directory: 源是普通文件 / 目标位于源内部 / 跳过 dotfile 与 symlink。
    let err_not_dir = do_copy_directory(
        &src_file.to_string_lossy(),
        &dir.join("copy_out").to_string_lossy(),
    )
    .expect_err("copy_directory on file must fail");
    assert!(err_not_dir.contains("not a directory"), "{err_not_dir}");

    let err_into_self = do_copy_directory(
        &src_dir.to_string_lossy(),
        &src_dir.join("nested").to_string_lossy(),
    )
    .expect_err("copy into self must fail");
    assert!(err_into_self.contains("into itself"), "{err_into_self}");

    fs::write(src_dir.join(".ignored"), "skip").expect("write dotfile");
    fs::write(src_dir.join("real.md"), "ok").expect("write real");
    #[cfg(unix)]
    {
        let _ = std::os::unix::fs::symlink(&src_file, src_dir.join("sym.md"));
    }
    let copy_dest = dir.join("copied_dir");
    let copied = do_copy_directory(&src_dir.to_string_lossy(), &copy_dest.to_string_lossy())
        .expect("copy_directory ok");
    assert_eq!(copied.len(), 1);
    assert!(copy_dest.join("real.md").is_file());
    assert!(!copy_dest.join(".ignored").exists());

    // 3) delete_path_locked_with_retries: 不存在目标报错；删除目录与普通文件。
    let err_del_missing = delete_path_locked_with_retries(&dir.join("nope.txt"), "nope.txt")
        .expect_err("missing delete must fail");
    assert!(
        err_del_missing.contains("Failed to delete"),
        "{err_del_missing}"
    );

    let del_dir = dir.join("to_remove_dir");
    fs::create_dir_all(&del_dir).expect("mkdir del_dir");
    fs::write(del_dir.join("a.txt"), "a").expect("write a");
    delete_path_locked_with_retries(&del_dir, "to_remove_dir").expect("delete dir ok");
    assert!(!del_dir.exists());

    let del_file = dir.join("to_remove.txt");
    fs::write(&del_file, "bye").expect("write del_file");
    delete_path_locked_with_retries(&del_file, "to_remove.txt").expect("delete file ok");
    assert!(!del_file.exists());

    // 4) resolve_copy_dest_path 对未创建多层子目录正常解析。
    let resolved = resolve_copy_dest_path(&dir.join("new_a").join("new_b")).expect("resolve ok");
    assert!(resolved.ends_with("new_b"));
}

#[test]
fn commit_exclusive_staged_covers_race_fallback_and_hard_link_errors() {
    let dir = TempDir::new("excl-staged");
    let dest_file = dir.join("dest.txt");
    let dest_dir = dir.join("dest_dir");
    fs::create_dir_all(&dest_dir).expect("mkdir dest_dir");

    // 1. AlreadyExists with regular file -> Ok
    fs::write(&dest_file, "existing").expect("write existing");
    let mut s1 = StagedBytes::prepare_from_reader(&dest_file, std::io::Cursor::new(b"new"), None)
        .expect("stage 1");
    commit_exclusive_staged(&mut s1, &dest_file, |_, _| {
        Err(std::io::Error::from(ErrorKind::AlreadyExists))
    })
    .expect("already exists regular file is ok");

    // 2. AlreadyExists with non-regular file (dir) -> Err
    let mut s2 = StagedBytes::prepare_from_reader(&dest_dir, std::io::Cursor::new(b"new"), None)
        .expect("stage 2");
    assert!(commit_exclusive_staged(&mut s2, &dest_dir, |_, _| {
        Err(std::io::Error::from(ErrorKind::AlreadyExists))
    })
    .expect_err("already exists dir must err")
    .contains("not a regular file"));

    // 3. Unsupported fallback: existing file -> Ok, dir -> Err, NotFound -> commit
    let mut s3 = StagedBytes::prepare_from_reader(&dest_file, std::io::Cursor::new(b"new"), None)
        .expect("stage 3");
    commit_exclusive_staged(&mut s3, &dest_file, |_, _| {
        Err(std::io::Error::from(ErrorKind::Unsupported))
    })
    .expect("unsupported fallback with existing file is ok");

    let mut s4 = StagedBytes::prepare_from_reader(&dest_dir, std::io::Cursor::new(b"new"), None)
        .expect("stage 4");
    assert!(commit_exclusive_staged(&mut s4, &dest_dir, |_, _| {
        Err(std::io::Error::from(ErrorKind::Unsupported))
    })
    .expect_err("unsupported fallback with dir must err")
    .contains("not a regular file"));

    let fresh = dir.join("fresh.txt");
    let mut s5 = StagedBytes::prepare_from_reader(&fresh, std::io::Cursor::new(b"hello"), None)
        .expect("stage 5");
    commit_exclusive_staged(&mut s5, &fresh, |_, _| {
        Err(std::io::Error::from(ErrorKind::Unsupported))
    })
    .expect("unsupported fallback commits fresh file");
    assert_eq!(fs::read_to_string(&fresh).expect("read fresh"), "hello");

    // 4. Other hard_link error propagates formatted message
    let other_dest = dir.join("other.txt");
    let mut s6 = StagedBytes::prepare_from_reader(&other_dest, std::io::Cursor::new(b"data"), None)
        .expect("stage 6");
    let err = commit_exclusive_staged(&mut s6, &other_dest, |_, _| {
        Err(std::io::Error::other("link boom"))
    })
    .expect_err("unexpected hard_link error must fail");
    assert!(
        err.contains("Failed to create exclusive copy") && err.contains("link boom"),
        "{err}"
    );
}

#[cfg(unix)]
#[test]
fn fs_transfer_unix_enotdir_and_unreadable_dir_errors() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new("transfer-unix-edges");
    let blocker = dir.join("blocker");
    fs::write(&blocker, "not-a-dir").expect("write blocker");

    // resolve_copy_dest_path ENOTDIR
    assert!(resolve_copy_dest_path(&blocker.join("child")).is_err());

    // commit_exclusive_staged Unsupported fallback ENOTDIR
    let src_tmp = dir.join("tmp.txt");
    let mut staged = StagedBytes::prepare_from_reader(&src_tmp, std::io::Cursor::new(b"x"), None)
        .expect("stage");
    assert!(
        commit_exclusive_staged(&mut staged, &blocker.join("child"), |_, _| {
            Err(std::io::Error::from(ErrorKind::Unsupported))
        })
        .expect_err("ENOTDIR in fallback must fail")
        .contains("Failed to inspect copy destination")
    );

    // do_copy_directory with unreadable source dir (non-root only)
    let locked_dir = dir.join("locked");
    fs::create_dir_all(&locked_dir).expect("mkdir locked");
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if fs::read_dir(&locked_dir).is_err() {
        let copy_res = do_copy_directory(
            &locked_dir.to_string_lossy(),
            &dir.join("out_locked").to_string_lossy(),
        );
        assert!(copy_res.is_err());
    }
    let _ = fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755));
}

#[test]
fn wave3c_fs_transfer_scope_symlink_and_rollback_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let proj = GateProject::new("w3c-transfer");
    let root = proj.root();
    let outside = TempDir::new("w3c-transfer-out");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(root).expect("grant project root");

    let src = root.join("QM").join("chapters").join("ch1.md");
    let dest = root.join("backups").join("ch1.md");
    fs::write(&src, "v1").expect("write src");
    let src_str = src.to_string_lossy().into_owned();
    let dest_str = dest.to_string_lossy().into_owned();
    let outside_str = outside.join("ext.md").to_string_lossy().into_owned();

    // 1. Scope denials on copy/delete helpers
    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(do_copy_file(&outside_str, &dest_str, false).is_err());
        assert!(do_copy_file(&src_str, &outside_str, false).is_err());
        assert!(do_copy_directory(&outside.path().to_string_lossy(), &dest_str).is_err());
        assert!(do_delete_file(&outside_str).is_err());
        assert!(do_delete_file_if_unchanged(&outside_str, "x").is_err());
    });

    // 2. Overwrite copy + exclusive copy onto directory error + empty filename error
    do_copy_file(&src_str, &dest_str, false).expect("copy ok");
    fs::write(&src, "v2").expect("update src");
    do_copy_file(&src_str, &dest_str, false).expect("overwrite ok");
    assert_eq!(fs::read_to_string(&dest).expect("read dest"), "v2");
    let dir_target = root.join("backups").join("dir_target");
    fs::create_dir_all(&dir_target).expect("mkdir dir_target");
    let excl_err = do_copy_file(&src_str, &dir_target.to_string_lossy(), true)
        .expect_err("exclusive onto dir must err");
    assert!(excl_err.contains("not a regular file"), "{excl_err}");
    assert!(do_copy_file(&src_str, "/", false).is_err());

    // 3. remove_regular_file_if_unchanged missing, dir, changed, and matching
    let missing = root.join("backups").join("gone.md");
    assert!(remove_regular_file_if_unchanged(&missing, b"x").is_ok());
    assert!(remove_regular_file_if_unchanged(&dir_target, b"x").is_err());
    let changed_err = remove_regular_file_if_unchanged(&dest, b"stale")
        .expect_err("changed file must stay untouched");
    assert!(changed_err.contains("target changed"), "{changed_err}");
    assert!(remove_regular_file_if_unchanged(&dest, b"v2").is_ok());
    assert!(!dest.exists());

    // 4. Unix symlink & ENOTDIR branches
    #[cfg(unix)]
    {
        let link_file = root.join("backups").join("sym.md");
        std::os::unix::fs::symlink(&src, &link_file).expect("symlink file");
        assert!(remove_regular_file_if_unchanged(&link_file, b"v2").is_err());
        assert!(check_target_not_symlink_or_reparse(&src.join("child"), "delete").is_err());
        let link_dir = root.join("backups").join("sym-dir");
        std::os::unix::fs::symlink(outside.path(), &link_dir).expect("symlink dir");
        let dir_err = do_copy_directory(
            &link_dir.to_string_lossy(),
            &root.join("backups").join("out").to_string_lossy(),
        )
        .expect_err("symlink dir source must fail");
        assert!(
            dir_err.to_ascii_lowercase().contains("symlink"),
            "{dir_err}"
        );
    }
}

#[test]
fn do_archive_and_remove_entity_page_governs_alias_and_superseded_cleanup_without_weakening_delete_file(
) {
    let _serial = crate::agent_gate::gate_test_serial();
    let proj = GateProject::new("governed-entity-archive");
    let root = proj.root();

    let chars_dir = root.join("QM").join("entities").join("characters");
    fs::create_dir_all(&chars_dir).expect("mkdir QM/entities/characters");

    // 1. Issue #73: entity.merge_aliases 归档并移除分裂别名页（同步落盘审计 + 字节无损归档）
    let alias_page = chars_dir.join("吕掌柜.md");
    let alias_body = "---\ntitle: \"吕掌柜\"\n---\n\n# 吕掌柜\n\n账房老掌柜。\n";
    fs::write(&alias_page, alias_body).expect("write alias page");
    let alias_archive = root
        .join(".novel")
        .join("archived-entity-aliases")
        .join("2026-12-28-吕掌柜.md");

    do_archive_and_remove_entity_page(
        &alias_page.to_string_lossy(),
        &alias_archive.to_string_lossy(),
        "entity_alias_merge",
    )
    .expect("governed alias archive must succeed");
    assert!(!alias_page.exists(), "source alias page should be removed");
    assert_eq!(
        fs::read_to_string(&alias_archive).expect("read archived alias"),
        alias_body
    );

    // 同步审计日志必须立刻可见（不依赖异步 flush）
    let audit_log = fs::read_to_string(root.join(".novel").join("audit").join("gate-audit.jsonl"))
        .expect("read gate audit log");
    assert!(
        audit_log.contains("governedEntityArchive") && audit_log.contains("entity_alias_merge"),
        "expected synchronous governedEntityArchive audit record, got: {audit_log}"
    );

    // 2. Issue #74: superseded entity cleanup 归档并移除旧实体页，且幂等（已移除时重复调用返回 Ok）
    let stale_page = root.join("QM").join("entities").join("旧实页.md");
    let stale_body = "---\nsource: 028.snapshot.json\n---\n旧内容";
    fs::write(&stale_page, stale_body).expect("write stale page");
    let stale_archive = root
        .join(".novel")
        .join("archived-superseded-entities")
        .join("ch-28-旧实页.md");

    do_archive_and_remove_entity_page(
        &stale_page.to_string_lossy(),
        &stale_archive.to_string_lossy(),
        "superseded_entity_cleanup",
    )
    .expect("superseded entity archive must succeed");
    assert!(!stale_page.exists());
    assert_eq!(
        fs::read_to_string(&stale_archive).expect("read archived stale"),
        stale_body
    );
    // 幂等重放
    do_archive_and_remove_entity_page(
        &stale_page.to_string_lossy(),
        &stale_archive.to_string_lossy(),
        "superseded_entity_cleanup",
    )
    .expect("idempotent replay when source already archived");

    // 3. 安全红线不变：通用 delete_file 对 QM/entities/ 仍 100% 硬拒绝
    let protected_char = chars_dir.join("周守业.md");
    fs::write(&protected_char, "# 周守业\n").expect("write protected char");
    let del_err = do_delete_file(&protected_char.to_string_lossy())
        .expect_err("generic delete_file on QM/entities must remain GATE_DENIED");
    assert!(
        del_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "unexpected error: {del_err}"
    );
    assert!(protected_char.exists());

    // 4. 安全红线不变：禁止用 archive_and_remove_entity_page 越界删除 QM/chapters/ 或归档到非法目录
    let ch1 = root.join("QM").join("chapters").join("ch-01.md");
    fs::write(&ch1, "# 第一章\n").expect("write ch1");
    let chapter_err = do_archive_and_remove_entity_page(
        &ch1.to_string_lossy(),
        &root
            .join(".novel")
            .join("archived-entity-aliases")
            .join("ch-01.md")
            .to_string_lossy(),
        "entity_alias_merge",
    )
    .expect_err("QM/chapters must never be allowed in governed entity archive");
    assert!(
        chapter_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "unexpected error: {chapter_err}"
    );
    assert!(ch1.exists());

    let bad_arc_err = do_archive_and_remove_entity_page(
        &protected_char.to_string_lossy(),
        &root.join("backups").join("evil.md").to_string_lossy(),
        "entity_alias_merge",
    )
    .expect_err("archive outside .novel/archived-{entity-aliases,superseded-entities} must fail");
    assert!(
        bad_arc_err.starts_with(crate::agent_gate::GATE_DENIED_PREFIX),
        "unexpected error: {bad_arc_err}"
    );
    assert!(protected_char.exists());
}
