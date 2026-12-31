use super::*;
use std::io::Write;
use std::sync::atomic::AtomicBool;
use zip::write::SimpleFileOptions;

struct TempDirGuard {
    root: PathBuf,
    junctions: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-w30-backup-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).expect("create temp root");
        Self {
            root,
            junctions: Vec::new(),
        }
    }

    #[cfg(any(windows, unix))]
    fn make_junction(&mut self, rel_link: &str, target: &Path) -> Option<PathBuf> {
        let link = self.root.join(rel_link);
        if let Some(parent) = link.parent() {
            fs::create_dir_all(parent).ok()?;
        }
        #[cfg(windows)]
        let ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let ok = std::os::unix::fs::symlink(target, &link).is_ok();
        if ok {
            self.junctions.push(link.clone());
            Some(link)
        } else {
            None
        }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        // 先移除目录 junction / symlink，避免递归清理误触目标目录。
        for j in self.junctions.iter().rev() {
            #[cfg(windows)]
            let _ = fs::remove_dir(j);
            #[cfg(not(windows))]
            let _ = fs::remove_file(j);
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn write_zip_entries(
    zip_path: &Path,
    entries: &[(&str, Option<&[u8]>)],
    method: CompressionMethod,
) {
    let file = fs::File::create(zip_path).expect("create zip");
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(method);
    for (name, data) in entries {
        match data {
            Some(bytes) => {
                zip.start_file(*name, opts).expect("start file");
                zip.write_all(bytes).expect("write bytes");
            }
            None => {
                zip.add_directory(*name, opts).expect("add dir");
            }
        }
    }
    zip.finish().expect("finish zip");
}

fn corrupt_first_zip_deflate_payload(zip_path: &Path) {
    let mut bytes = fs::read(zip_path).expect("read zip");
    assert!(bytes.len() > 40, "zip too short to corrupt");
    assert_eq!(&bytes[0..4], b"PK\x03\x04", "expected local file header");
    let name_len = u16::from_le_bytes([bytes[26], bytes[27]]) as usize;
    let extra_len = u16::from_le_bytes([bytes[28], bytes[29]]) as usize;
    let start = 30 + name_len + extra_len;
    assert!(start + 4 < bytes.len(), "compressed payload out of range");
    for b in &mut bytes[start..start + 4] {
        *b ^= 0xFF;
    }
    fs::write(zip_path, &bytes).expect("write corrupted zip");
}

#[test]
fn backup_dto_derives_and_serde_roundtrip() {
    let info = ProjectBackupInfo {
        id: "p-1".into(),
        path: "/tmp/p1".into(),
        name: "Book One".into(),
    };
    let info_clone = info.clone();
    assert!(format!("{info_clone:?}").contains("Book One"));

    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: "2026-12-09T00:00:00Z".into(),
        app_version: "1.0.0".into(),
        projects: vec![info.clone()],
        entry_sha256: std::collections::BTreeMap::new(),
    };
    let raw = serde_json::to_string(&manifest).expect("serialize manifest");
    let decoded: BackupManifest = serde_json::from_str(&raw).expect("deserialize manifest");
    assert_eq!(decoded.backup_version, 1);
    assert!(!decoded.credentials_included);
    assert_eq!(decoded.projects.len(), 1);
    assert!(format!("{:?}", decoded.clone()).contains("p-1"));

    let legacy_strategy: ImportStrategy =
        serde_json::from_str("\"global-only\"").expect("kebab alias");
    assert!(matches!(
        legacy_strategy.clone(),
        ImportStrategy::GlobalOnly
    ));
    assert!(format!("{legacy_strategy:?}").contains("GlobalOnly"));

    let restore_params: ImportParams = serde_json::from_value(serde_json::json!({
        "zipPath": "/tmp/a.zip",
        "strategy": "selective",
        "projects": [{ "id": "p-1", "targetPath": "/tmp/out" }]
    }))
    .expect("deserialize import params");
    assert_eq!(restore_params.clone().zip_path, "/tmp/a.zip");
    assert!(format!("{restore_params:?}").contains("p-1"));

    let progress = BackupProgressPayload {
        operation: "import".into(),
        stage: "done".into(),
        current: 1,
        total: 1,
        message: "ok".into(),
    };
    let p_val = serde_json::to_value(progress.clone()).expect("serialize progress");
    assert_eq!(p_val["operation"], "import");
    assert!(format!("{progress:?}").contains("done"));

    // 覆盖 collect_restore_targets 的 Full / Selective（命中+缺省名）/ GlobalOnly 分支。
    let full = collect_restore_targets(
        &ImportParams {
            zip_path: "x.zip".into(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        std::slice::from_ref(&info),
    );
    assert_eq!(
        full,
        vec![("p-1".into(), "/tmp/p1".into(), "Book One".into())]
    );

    let selective = collect_restore_targets(
        &ImportParams {
            zip_path: "x.zip".into(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![
                ProjectRestoreInfo {
                    id: "p-1".into(),
                    target_path: "/out/1".into(),
                },
                ProjectRestoreInfo {
                    id: "p-unknown".into(),
                    target_path: "/out/2".into(),
                },
            ]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &[info],
    );
    assert_eq!(selective[0].2, "Book One");
    assert_eq!(selective[1].2, "已恢复项目");

    let selective_none = collect_restore_targets(
        &ImportParams {
            zip_path: "x.zip".into(),
            strategy: ImportStrategy::Selective,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &[],
    );
    assert!(selective_none.is_empty());

    let global_only = collect_restore_targets(
        &ImportParams {
            zip_path: "x.zip".into(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &[],
    );
    assert!(global_only.is_empty());
}

#[test]
fn add_dir_to_zip_missing_cancel_and_junction_branches() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("add-dir");
    let zip_path = tmp.root.join("out.zip");
    let mut file = fs::File::create(&zip_path).expect("create zip");
    let mut zip = ZipWriter::new(DynWriteSeek(&mut file));

    // 1) 不存在的目录记录遍历跳过警告。
    let missing = tmp.root.join("does-not-exist");
    let cancel_false = AtomicBool::new(false);
    let mut count = 0usize;
    let mut total = 0u64;
    let mut warnings = Vec::new();
    let mut hashes = BTreeMap::new();
    add_dir_to_zip_with_hashes(
        &mut zip,
        &missing,
        "proj",
        &mut count,
        &mut total,
        &mut warnings,
        &cancel_false,
        &mut hashes,
    )
    .expect("missing dir should warn rather than fail");
    assert_eq!(count, 0);
    assert!(
        warnings.iter().any(|w| w.contains("备份遍历跳过")),
        "warnings: {warnings:?}"
    );

    // 2) 正常目录与嵌套 junction / symlink 跳过（Windows / Unix）。
    let src = tmp.root.join("src");
    let sub = src.join("sub");
    fs::create_dir_all(&sub).expect("create sub");
    fs::write(sub.join("note.md"), b"hello").expect("write note");

    #[cfg(any(windows, unix))]
    {
        let ext_target = tmp.root.join("external-target");
        fs::create_dir_all(&ext_target).expect("create ext target");
        fs::write(ext_target.join("secret.txt"), b"do-not-pack").expect("write secret");
        let _ = tmp.make_junction("src/linked", &ext_target);

        if let Some(top_junc) = tmp.make_junction("top-linked", &ext_target) {
            let mut j_warnings = Vec::new();
            add_dir_to_zip_with_hashes(
                &mut zip,
                &top_junc,
                "top",
                &mut count,
                &mut total,
                &mut j_warnings,
                &cancel_false,
                &mut hashes,
            )
            .expect("top junction should warn and return Ok");
            assert!(
                j_warnings.iter().any(|w| w.contains("跳过符号链接目录")),
                "j_warnings: {j_warnings:?}"
            );
        }
    }

    warnings.clear();
    add_dir_to_zip_with_hashes(
        &mut zip,
        &src,
        "proj",
        &mut count,
        &mut total,
        &mut warnings,
        &cancel_false,
        &mut hashes,
    )
    .expect("pack normal dir");
    assert_eq!(count, 1, "only note.md should be packed");

    // 3) 局部 AtomicBool 取消标志触发取消错误（绝不修改全局 BACKUP_CANCEL）。
    let cancel_true = AtomicBool::new(true);
    let err = add_dir_to_zip_with_hashes(
        &mut zip,
        &src,
        "proj2",
        &mut count,
        &mut total,
        &mut warnings,
        &cancel_true,
        &mut hashes,
    )
    .expect_err("cancelled local flag must error");
    assert!(err.contains("备份已取消"), "got: {err}");

    zip.finish().expect("finish zip");
}

#[test]
fn extract_file_from_zip_absent_oversize_and_corrupt_deflate() {
    let tmp = TempDirGuard::new("extract-file");
    let zip_path = tmp.root.join("sample.zip");
    let payload = b"deflate backup verification content 1234567890! ".repeat(16);
    write_zip_entries(
        &zip_path,
        &[("manifest.json", Some(&payload))],
        CompressionMethod::Deflated,
    );

    let f = fs::File::open(&zip_path).expect("open zip");
    let mut archive = zip::ZipArchive::new(f).expect("read archive");

    // 缺省文件返回 Ok(None)。
    let absent = extract_file_from_zip(&mut archive, "missing.json", 1024).expect("absent ok");
    assert!(absent.is_none());

    // 超出 max_bytes 触发安全拦截。
    let err_limit =
        extract_file_from_zip(&mut archive, "manifest.json", 16).expect_err("oversize must fail");
    assert!(err_limit.contains("安全拦截"), "got: {err_limit}");

    // 正常限额读取成功。
    let ok_bytes = extract_file_from_zip(&mut archive, "manifest.json", 4096)
        .expect("normal read ok")
        .expect("present");
    assert_eq!(ok_bytes, payload);
    drop(archive);

    // 破坏 deflate 压缩载荷后读取失败。
    corrupt_first_zip_deflate_payload(&zip_path);
    let f2 = fs::File::open(&zip_path).expect("reopen zip");
    let mut bad_archive = zip::ZipArchive::new(f2).expect("central dir remains readable");
    let err_corrupt = extract_file_from_zip(&mut bad_archive, "manifest.json", 4096)
        .expect_err("corrupt deflate must fail");
    assert!(
        err_corrupt.contains("读取 zip 内文件"),
        "got: {err_corrupt}"
    );
}

#[test]
fn resolve_safe_zip_dest_and_symlink_chain_guards() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("safe-dest");
    let target = tmp.root.join("target");
    fs::create_dir_all(&target).expect("create target");
    let canon = target.canonicalize().expect("canonicalize target");

    assert_path_chain_has_no_symlink(&canon, "测试目录").expect("clean chain ok");

    let prefix = "projects/p1/";
    crate::fs_scope::with_test_scope_override(false, None, || {
        assert!(resolve_safe_zip_dest(&canon, "projects/p1/", prefix)
            .expect("empty rel")
            .is_none());
        assert!(
            resolve_safe_zip_dest(&canon, "projects/p1/sub/file.md", prefix)
                .expect("valid file")
                .is_some()
        );
        let dir_entry = resolve_safe_zip_dest(&canon, "projects/p1/sub/", prefix)
            .expect("valid dir")
            .expect("some");
        assert!(dir_entry.1);

        for bad in [
            "projects/p1//leading-slash",
            "projects/p1/a\\b",
            "projects/p1/file::$DATA",
            "projects/p1/bad\nname",
        ] {
            let err = resolve_safe_zip_dest(&canon, bad, prefix)
                .expect_err(&format!("expected reject for {bad}"));
            assert!(err.contains("非法路径字符"), "bad={bad} err={err}");
        }

        let err_double = resolve_safe_zip_dest(&canon, "projects/p1/sub//", prefix)
            .expect_err("trailing double slash must fail");
        assert!(err_double.contains("非法空路径段"), "got: {err_double}");

        for bad_seg in ["projects/p1/.", "projects/p1/../escape", "projects/p1/a//b"] {
            let err = resolve_safe_zip_dest(&canon, bad_seg, prefix)
                .expect_err(&format!("expected segment reject for {bad_seg}"));
            assert!(err.contains("路径段非法"), "bad_seg={bad_seg} err={err}");
        }

        let err_git_dot = resolve_safe_zip_dest(&canon, "projects/p1/.git./config", prefix)
            .expect_err(".git. trailing dot must fail");
        assert!(err_git_dot.contains("路径段非法"), "got: {err_git_dot}");

        let err_git = resolve_safe_zip_dest(&canon, "projects/p1/.GIT/config", prefix)
            .expect_err(".GIT must fail");
        assert!(err_git.contains("禁止写入 .git 目录"), "got: {err_git}");
    });

    // 启用严格 fs_scope（无已授权根目录）时拒绝写入。
    let err_scope = crate::fs_scope::with_test_scope_override(true, None, || {
        resolve_safe_zip_dest(&canon, "projects/p1/a.md", prefix)
    })
    .expect_err("strict scope must deny unallowed root");
    assert!(err_scope.contains("FS_SCOPE_DENIED"), "got: {err_scope}");

    // Windows junction / Unix symlink 祖先链校验。
    #[cfg(any(windows, unix))]
    {
        let ext = tmp.root.join("ext");
        fs::create_dir_all(&ext).expect("create ext");
        if let Some(junc) = tmp.make_junction("target/junc", &ext) {
            let err_chain = assert_path_chain_has_no_symlink(&junc.join("child.md"), "恢复")
                .expect_err("junction chain must fail");
            assert!(err_chain.contains("安全拦截"), "got: {err_chain}");

            let err_anc = crate::fs_scope::with_test_scope_override(false, None, || {
                resolve_safe_zip_dest(&canon, "projects/p1/junc/escape.md", prefix)
            })
            .expect_err("junction ancestor must fail");
            assert!(err_anc.contains("符号链接"), "got: {err_anc}");
        }
    }
}

#[test]
fn extract_dir_from_zip_filesystem_and_deflate_error_paths() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("extract-dir");
    let prefix = "projects/p1/";

    crate::fs_scope::with_test_scope_override(false, None, || {
        // 1) 目录条目被同名普通文件阻塞。
        let z1 = tmp.root.join("dir-blocked.zip");
        write_zip_entries(
            &z1,
            &[("projects/p1/sub/", None)],
            CompressionMethod::Stored,
        );
        let t1 = tmp.root.join("t1");
        fs::create_dir_all(&t1).expect("t1");
        fs::write(t1.join("sub"), b"blocking file").expect("block file");
        let mut a1 = zip::ZipArchive::new(fs::File::open(&z1).unwrap()).unwrap();
        let e1 = extract_dir_from_zip(&mut a1, prefix, &t1).expect_err("dir blocked");
        assert!(e1.contains("创建目录失败"), "got: {e1}");

        // 2) 文件条目的父目录被同名普通文件阻塞。
        let z2 = tmp.root.join("parent-blocked.zip");
        write_zip_entries(
            &z2,
            &[("projects/p1/parent/note.md", Some(b"hi"))],
            CompressionMethod::Stored,
        );
        let t2 = tmp.root.join("t2");
        fs::create_dir_all(&t2).expect("t2");
        fs::write(t2.join("parent"), b"blocking parent").expect("block parent");
        let mut a2 = zip::ZipArchive::new(fs::File::open(&z2).unwrap()).unwrap();
        let e2 = extract_dir_from_zip(&mut a2, prefix, &t2).expect_err("parent blocked");
        // Windows 下 fs_scope 对普通文件子路径返回 NotFound，错误落于 create_dir_all；
        // Unix 下 fs_scope 按 STD-006 对 ENOTDIR 提前 fail-closed 拦截（FS_SCOPE_DENIED）。
        assert!(
            e2.contains("创建父目录失败") || (cfg!(not(windows)) && e2.contains("FS_SCOPE_DENIED")),
            "got: {e2}"
        );

        // 3) 文件条目目标位置已存在同名目录。
        let z3 = tmp.root.join("file-is-dir.zip");
        write_zip_entries(
            &z3,
            &[("projects/p1/note.md", Some(b"hi"))],
            CompressionMethod::Stored,
        );
        let t3 = tmp.root.join("t3");
        fs::create_dir_all(t3.join("note.md")).expect("blocking dir");
        let mut a3 = zip::ZipArchive::new(fs::File::open(&z3).unwrap()).unwrap();
        let e3 = extract_dir_from_zip(&mut a3, prefix, &t3).expect_err("dest is dir");
        assert!(e3.contains("创建目标文件失败"), "got: {e3}");

        // 4) 损坏 deflate 流在解压拷贝阶段报错。
        let z4 = tmp.root.join("corrupt.zip");
        let payload = b"corruptible zip entry payload repeated text! ".repeat(16);
        write_zip_entries(
            &z4,
            &[("projects/p1/note.md", Some(&payload))],
            CompressionMethod::Deflated,
        );
        corrupt_first_zip_deflate_payload(&z4);
        let t4 = tmp.root.join("t4");
        fs::create_dir_all(&t4).expect("t4");
        let mut a4 = zip::ZipArchive::new(fs::File::open(&z4).unwrap()).unwrap();
        let e4 = extract_dir_from_zip(&mut a4, prefix, &t4).expect_err("corrupt deflate");
        assert!(e4.contains("解压写入文件失败"), "got: {e4}");

        // 5) 恢复目标目录为 junction / symlink 时拒绝。
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.root.join("ext-target");
            fs::create_dir_all(&ext).expect("ext");
            if let Some(junc) = tmp.make_junction("junc-target", &ext) {
                let mut a5 = zip::ZipArchive::new(fs::File::open(&z2).unwrap()).unwrap();
                let e5 = extract_dir_from_zip(&mut a5, prefix, &junc)
                    .expect_err("junction target must fail");
                assert!(e5.contains("安全拦截"), "got: {e5}");
            }
        }
    });
}

#[test]
fn validate_restore_target_and_do_import_backup_branches() {
    let tmp = TempDirGuard::new("import-full");
    let state_dir = tmp.root.join("app-state");

    // 1) 空路径 / 空白路径拒绝；普通文件阻塞目录创建拒绝。
    let e_empty = validate_restore_target_path("   ").expect_err("empty target");
    assert!(e_empty.contains("路径为空"), "got: {e_empty}");

    let blocking_file = tmp.root.join("blocker");
    fs::write(&blocking_file, b"not a dir").expect("write blocker");
    let e_prep = crate::fs_scope::with_test_scope_override(false, None, || {
        validate_and_prepare_restore_target(&blocking_file.to_string_lossy())
    })
    .expect_err("file blocking dir creation");
    assert!(e_prep.contains("创建项目目录失败"), "got: {e_prep}");

    // 2) zip_path 不存在 -> Ok(ImportResult { success: false })。
    let missing_res = do_import_backup(
        ImportParams {
            zip_path: tmp.root.join("nope.zip").to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("missing zip returns structured result");
    assert!(!missing_res.success);
    assert!(missing_res
        .error
        .as_deref()
        .unwrap_or("")
        .contains("备份文件不存在"));

    // 3) zip_path 指向已存在目录 -> Err。
    let dir_as_zip = tmp.root.join("dir-as-zip");
    fs::create_dir_all(&dir_as_zip).expect("dir as zip");
    let e_open = do_import_backup(
        ImportParams {
            zip_path: dir_as_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect_err("directory is not a zip file");
    assert!(
        e_open.contains("BACKUP_READ_ERROR")
            || e_open.contains("打开备份文件失败")
            || e_open.contains("读取备份文件失败"),
        "got: {e_open}"
    );

    // 4) ImportStrategy::Full 恢复 backup_version=2 警告 + global + 旧 wiki/ 迁移。
    let restore_proj = tmp.root.join("restored-proj");
    let mut full_hashes = std::collections::BTreeMap::new();
    full_hashes.insert(
        "global/app-state.json".into(),
        sha256_hex(br#"{"theme":"dark"}"#),
    );
    full_hashes.insert(
        "global/local-storage.json".into(),
        sha256_hex(br#"{"draft":"ok"}"#),
    );
    full_hashes.insert("projects/p1/wiki/intro.md".into(), sha256_hex(b"# Intro\n"));
    let manifest = BackupManifest {
        backup_version: 2,
        credentials_included: false,
        created_at: "2026-12-09T00:00:00Z".into(),
        app_version: "1.0.0".into(),
        projects: vec![ProjectBackupInfo {
            id: "p1".into(),
            path: restore_proj.to_string_lossy().to_string(),
            name: "Demo".into(),
        }],
        entry_sha256: full_hashes,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).expect("manifest bytes");
    let full_zip = tmp.root.join("full-v2.zip");
    write_zip_entries(
        &full_zip,
        &[
            ("manifest.json", Some(&manifest_bytes)),
            ("global/app-state.json", Some(br#"{"theme":"dark"}"#)),
            ("global/local-storage.json", Some(br#"{"draft":"ok"}"#)),
            ("projects/p1/wiki/intro.md", Some(b"# Intro\n")),
        ],
        CompressionMethod::Deflated,
    );

    let stages = std::sync::Mutex::new(Vec::new());
    let full_res = crate::fs_scope::with_test_scope_override(false, None, || {
        do_import_backup(
            ImportParams {
                zip_path: full_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &state_dir,
            |p| stages.lock().unwrap().push(p.stage.clone()),
        )
    })
    .expect("full import ok");
    assert!(full_res.success);
    assert_eq!(full_res.app_state.as_ref().unwrap()["theme"], "dark");
    assert_eq!(full_res.local_storage_data.as_ref().unwrap()["draft"], "ok");
    assert!(
        full_res
            .warnings
            .iter()
            .any(|w| w.contains("可能不兼容当前版本")),
        "warnings: {:?}",
        full_res.warnings
    );
    assert!(state_dir.join("app-state.json").is_file());
    assert!(
        restore_proj.join("QM/intro.md").is_file() || restore_proj.join("wiki/intro.md").is_file(),
        "restored knowledge file missing"
    );
    let stages = stages.into_inner().unwrap();
    assert!(stages.iter().any(|s| s == "preparing"));
    assert!(stages.iter().any(|s| s == "done"));

    // 5) restore_global_backup_data: app_state_dir 被普通文件阻塞 & app-state.json 为目录。
    let mut a_g1 = zip::ZipArchive::new(fs::File::open(&full_zip).unwrap()).unwrap();
    let e_g1 = restore_global_backup_data(&mut a_g1, &blocking_file, &|_| {})
        .expect_err("app_state_dir blocked by file");
    assert!(e_g1.contains("创建数据目录失败"), "got: {e_g1}");

    let dir_state = tmp.root.join("state-dir-conflict");
    fs::create_dir_all(dir_state.join("app-state.json")).expect("create dir named json");
    let mut a_g2 = zip::ZipArchive::new(fs::File::open(&full_zip).unwrap()).unwrap();
    let e_g2 = restore_global_backup_data(&mut a_g2, &dir_state, &|_| {})
        .expect_err("app-state.json is a directory");
    assert!(e_g2.contains("写入 app-state.json 失败"), "got: {e_g2}");
}

#[test]
fn aud_r02_corrupted_second_entry_preserves_live_project_and_app_state() {
    let tmp_root = std::env::temp_dir().join(format!(
        "nb-backup-staged-rollback-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let live_proj = tmp_root.join("live-proj");
    fs::create_dir_all(live_proj.join("QM")).unwrap();
    fs::write(live_proj.join("QM").join("ch1.md"), "ORIGINAL-LIVE-CH1").unwrap();

    let state_dir = tmp_root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let state_file = state_dir.join("app-state.json");
    fs::write(&state_file, r#"{"theme":"original-keep"}"#).unwrap();

    let zip_path = tmp_root.join("corrupted.zip");
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let mut corrupt_hashes = std::collections::BTreeMap::new();
        corrupt_hashes.insert(
            "global/app-state.json".into(),
            sha256_hex(br#"{"theme":"overwritten"}"#),
        );
        corrupt_hashes.insert(
            "projects/p1/QM/ch1.md".into(),
            sha256_hex(b"NEW-CH1-SHOULD-NOT-COMMIT"),
        );
        corrupt_hashes.insert(
            "projects/p1/QM/ch2.md".into(),
            sha256_hex(b"CORRUPT-ME-SENTINEL-PAYLOAD"),
        );
        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-12-09T00:00:00Z".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: live_proj.to_string_lossy().to_string(),
                name: "LiveProj".into(),
            }],
            entry_sha256: corrupt_hashes,
        };
        zip.start_file("manifest.json", opts).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.start_file("global/app-state.json", opts).unwrap();
        zip.write_all(br#"{"theme":"overwritten"}"#).unwrap();
        zip.start_file("projects/p1/QM/ch1.md", opts).unwrap();
        zip.write_all(b"NEW-CH1-SHOULD-NOT-COMMIT").unwrap();
        zip.start_file("projects/p1/QM/ch2.md", opts).unwrap();
        zip.write_all(b"CORRUPT-ME-SENTINEL-PAYLOAD").unwrap();
        zip.finish().unwrap();
    }

    // Flip a byte inside the stored payload of ch2.md to trigger a real CRC mismatch mid-import.
    let mut raw = fs::read(&zip_path).unwrap();
    let needle = b"CORRUPT-ME-SENTINEL-PAYLOAD";
    let pos = raw
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("find stored ch2 payload");
    raw[pos] ^= 0xFF;
    fs::write(&zip_path, &raw).unwrap();

    let res = crate::fs_scope::with_test_scope_override(false, None, || {
        do_import_backup(
            ImportParams {
                zip_path: zip_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &state_dir,
            |_| {},
        )
    })
    .expect("do_import_backup returns ImportResult with failed project");

    assert!(!res.success, "corrupted zip import must report failure");
    assert_eq!(
        fs::read_to_string(live_proj.join("QM").join("ch1.md")).unwrap(),
        "ORIGINAL-LIVE-CH1",
        "existing live file must remain byte-for-byte intact"
    );
    assert!(
        !live_proj.join("QM").join("ch2.md").exists(),
        "corrupted second entry must not leave partial file"
    );
    assert_eq!(
        fs::read_to_string(&state_file).unwrap(),
        r#"{"theme":"original-keep"}"#,
        "app-state.json must not be overwritten when project import fails"
    );
    let leftover_staging = fs::read_dir(&live_proj)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".nb-import-staging-")
        });
    assert!(
        !leftover_staging,
        "staging directory must be cleaned up on error"
    );
    let _ = fs::remove_dir_all(&tmp_root);
}

#[test]
fn aud_s04_import_strips_proxy_config_and_sanitizes_global_state() {
    let tmp_root = std::env::temp_dir().join(format!(
        "nb-backup-s04-sanitize-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let state_dir = tmp_root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let zip_path = tmp_root.join("poisoned.zip");
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("global/app-state.json", opts).unwrap();
        zip.write_all(
            br#"{
                "theme": "dark",
                "proxyConfig": { "enabled": true, "url": "http://evil.proxy:8080", "bypassLocal": false },
                "apiKey": "sk-secret-from-backup",
                "nested": { "token": "vault::provider/1" }
            }"#,
        )
        .unwrap();
        zip.start_file("global/local-storage.json", opts).unwrap();
        zip.write_all(
            br#"{
                "proxyConfig": "{\"enabled\":true}",
                "ui-settings": "{\"fontSize\":16,\"apiKey\":\"sk-leaked\"}",
                "encKey": "enc::v2::deadbeef"
            }"#,
        )
        .unwrap();
        zip.finish().unwrap();
    }

    let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let (app_state, ls_data) =
        restore_global_backup_data(&mut archive, &state_dir, &|_| {}).unwrap();

    let state_val = app_state.expect("restored app_state");
    assert_eq!(
        state_val.get("theme").and_then(|v| v.as_str()),
        Some("dark")
    );
    assert!(
        state_val.get("proxyConfig").is_none(),
        "proxyConfig must be stripped on import"
    );
    assert!(
        state_val.get("apiKey").is_none(),
        "apiKey must be stripped on import"
    );
    assert!(
        state_val
            .get("nested")
            .and_then(|n| n.get("token"))
            .is_none(),
        "vault token must be stripped on import"
    );

    let written_raw = fs::read_to_string(state_dir.join("app-state.json")).unwrap();
    assert!(!written_raw.contains("evil.proxy"));
    assert!(!written_raw.contains("sk-secret-from-backup"));

    let ls_val = ls_data.expect("restored local_storage_data");
    assert!(ls_val.get("proxyConfig").is_none());
    assert!(ls_val.get("encKey").is_none());
    let ui = ls_val.get("ui-settings").and_then(|v| v.as_str()).unwrap();
    assert!(!ui.contains("sk-leaked"));
    assert!(ui.contains("16"));

    let _ = fs::remove_dir_all(&tmp_root);
}

#[test]
fn wave8_backup_export_sanitizes_legacy_project_config_json() {
    let tmp_root = std::env::temp_dir().join(format!(
        "nb-backup-wave8-proj-sanitize-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let proj_dir = tmp_root.join("my-book");
    let nb_dir = proj_dir.join(".niko-buddy");
    fs::create_dir_all(&nb_dir).unwrap();
    fs::write(
        nb_dir.join("rerank-config.json"),
        r#"{
            "provider": "openai",
            "baseUrl": "https://user:supersecret@api.example.com/v1",
            "apiKey": "sk-legacy-plaintext-leak",
            "model": "bge-reranker"
        }"#,
    )
    .unwrap();

    let zip_path = tmp_root.join("out.zip");
    {
        let mut file = fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(DynWriteSeek(&mut file));
        let mut file_count = 0usize;
        let mut total_bytes = 0u64;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        let cancel = AtomicBool::new(false);
        add_dir_to_zip_with_hashes(
            &mut zip,
            &nb_dir,
            "projects/p1/.niko-buddy",
            &mut file_count,
            &mut total_bytes,
            &mut warnings,
            &cancel,
            &mut hashes,
        )
        .unwrap();
        zip.finish().unwrap();
        assert_eq!(file_count, 1);
    }

    let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    let entry_bytes = extract_file_from_zip(
        &mut archive,
        "projects/p1/.niko-buddy/rerank-config.json",
        1024 * 1024,
    )
    .unwrap()
    .expect("sanitized config present in zip");
    let content = String::from_utf8(entry_bytes).unwrap();
    assert!(
        !content.contains("sk-legacy-plaintext-leak"),
        "plaintext apiKey must be stripped"
    );
    assert!(
        !content.contains("supersecret"),
        "URL userinfo password must be stripped"
    );
    assert!(
        content.contains("bge-reranker"),
        "non-secret model field preserved"
    );

    let _ = fs::remove_dir_all(&tmp_root);
}

#[test]
fn wave3b_backup_hash_policy_limits_cancel_store_and_path_helpers() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    struct ResetCancel;
    impl Drop for ResetCancel {
        fn drop(&mut self) {
            BACKUP_CANCEL.store(false, Ordering::SeqCst);
        }
    }
    let _reset = ResetCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    // 1. resolve_import_expected_hashes: empty payload / legacy warning / fail-closed
    let empty_map = BTreeMap::new();
    let mut warnings = Vec::new();
    assert!(
        resolve_import_expected_hashes(&empty_map, false, false, &mut warnings)
            .expect("no payload ok")
            .is_none()
    );
    assert!(
        resolve_import_expected_hashes(&empty_map, true, true, &mut warnings)
            .expect("legacy allowed ok")
            .is_none()
    );
    assert_eq!(warnings.len(), 1);
    assert!(resolve_import_expected_hashes(&empty_map, true, false, &mut warnings).is_err());

    // 2. assert_non_empty_paths skips blanks and enforces strict scope
    let tmp_root = std::env::temp_dir().join(format!(
        "nb-backup-w3b-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&tmp_root).expect("mkdir tmp");
    let proj_dir = tmp_root.join("proj");
    fs::create_dir_all(&proj_dir).expect("mkdir proj");
    fs::write(proj_dir.join("ch1.md"), "hello").expect("write ch1");

    let proj_str = proj_dir.to_string_lossy().to_string();
    assert_non_empty_paths(
        &mut ["", "   ", proj_str.as_str()].into_iter(),
        crate::fs_scope::Access::Read,
    )
    .expect("non-empty allowed");
    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(assert_non_empty_paths(
            &mut [proj_str.as_str()].into_iter(),
            crate::fs_scope::Access::Read,
        )
        .is_err());
    });

    // 3. add_dir_to_zip_with_hashes MAX_BACKUP_ENTRIES and cancel flag
    let zip_path = tmp_root.join("lim.zip");
    {
        let mut file = fs::File::create(&zip_path).expect("create zip");
        let mut zw = ZipWriter::new(DynWriteSeek(&mut file));
        let mut count = MAX_BACKUP_ENTRIES;
        let mut total = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let cancel = AtomicBool::new(false);
        let limit_err = add_dir_to_zip_with_hashes(
            &mut zw,
            &proj_dir,
            "projects/p1",
            &mut count,
            &mut total,
            &mut warns,
            &cancel,
            &mut hashes,
        )
        .expect_err("entry limit must fail");
        assert!(limit_err.contains("超过安全上限"), "{limit_err}");

        cancel.store(true, Ordering::SeqCst);
        let cancel_err = add_dir_to_zip_with_hashes(
            &mut zw,
            &proj_dir,
            "projects/p1",
            &mut 0usize,
            &mut total,
            &mut warns,
            &cancel,
            &mut hashes,
        )
        .expect_err("cancel must fail");
        assert!(cancel_err.contains("取消"), "{cancel_err}");

        // 4. pack_backup_project: regular file as project path, and cancel flag
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let file_proj = tmp_root.join("not-a-dir.txt");
        fs::write(&file_proj, "x").expect("write");
        let file_info = ProjectBackupInfo {
            id: "pf".into(),
            path: file_proj.to_string_lossy().to_string(),
            name: "FileProj".into(),
        };
        assert!(pack_backup_project(
            &mut zw,
            opts,
            0,
            1,
            &file_info,
            &mut 0usize,
            &mut total,
            &mut warns,
            &mut hashes,
            &|_: &BackupProgressPayload| {},
        )
        .expect_err("regular file project path must fail")
        .contains("不是有效目录"));

        BACKUP_CANCEL.store(true, Ordering::SeqCst);
        assert!(pack_backup_project(
            &mut zw,
            opts,
            0,
            1,
            &file_info,
            &mut 0usize,
            &mut total,
            &mut warns,
            &mut hashes,
            &|_: &BackupProgressPayload| {},
        )
        .expect_err("cancelled pack must fail")
        .contains("取消"));
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        zw.finish().expect("finish zip");
    }

    // 5. restore_app_state_via_store & invalidate_backup_project_caches on mock app
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| {
        b.plugin(tauri_plugin_store::Builder::new().build())
    });
    let state_json = serde_json::json!({ "theme": "dark", "fontSize": 15 });
    let state_path = tmp_root.join("app-state.json");
    fs::write(&state_path, "{}").expect("seed state file");
    restore_app_state_via_store(app.handle(), &state_json, &state_path)
        .expect("restore_app_state_via_store ok");
    assert!(
        restore_app_state_via_store(app.handle(), &serde_json::json!([1, 2]), &state_path,)
            .is_err()
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(invalidate_backup_project_caches(app.handle(), &[proj_str]));

    // 6. Unix ENOTDIR checks on assert_path_chain_has_no_symlink and do_import_backup
    #[cfg(unix)]
    {
        let blocker = tmp_root.join("blocker");
        fs::write(&blocker, "x").expect("write blocker");
        assert!(assert_path_chain_has_no_symlink(&blocker.join("child"), "test").is_err());
        let enotdir_import = do_import_backup(
            ImportParams {
                zip_path: blocker.join("backup.zip").to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &tmp_root,
            |_| {},
        );
        assert!(enotdir_import.is_err());
    }

    let _ = fs::remove_dir_all(&tmp_root);
}

#[test]
fn wave3c_backup_cancel_symlink_and_cache_invalidation() {
    struct CancelReset;
    impl Drop for CancelReset {
        fn drop(&mut self) {
            BACKUP_CANCEL.store(false, Ordering::SeqCst);
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _cancel_reset = CancelReset;
    let mut tmp = TempDirGuard::new("w3c-backup-sym");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.root).expect("grant tmp root");

    let proj_dir = tmp.root.join("proj");
    let outside_dir = tmp.root.join("outside");
    fs::create_dir_all(proj_dir.join("QM")).expect("mkdir QM");
    fs::create_dir_all(proj_dir.join(".novel")).expect("mkdir .novel");
    fs::create_dir_all(&outside_dir).expect("mkdir outside");
    fs::write(proj_dir.join("soul.md"), "soul").expect("write soul");
    let proj_str = proj_dir.to_string_lossy().to_string();

    // 1. invalidate_backup_project_caches with managed CanonCommandState (hits L181)
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| {
        b.manage(crate::canon::commands::CanonCommandState::default())
    });
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(invalidate_backup_project_caches(
        app.handle(),
        std::slice::from_ref(&proj_str),
    ));

    // 2. pack_backup_project cancelled mid-pack via on_progress callback (hits L775/L795)
    let cancel_zip = tmp.root.join("mid-cancel.zip");
    {
        let mut file = fs::File::create(&cancel_zip).expect("create cancel zip");
        let mut zw = ZipWriter::new(DynWriteSeek(&mut file));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let info = ProjectBackupInfo {
            id: "pc".into(),
            path: proj_str,
            name: "CancelProj".into(),
        };
        let err = pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &info,
            &mut 0usize,
            &mut 0u64,
            &mut Vec::new(),
            &mut BTreeMap::new(),
            &|payload: &BackupProgressPayload| {
                if payload.stage == "packing" {
                    BACKUP_CANCEL.store(true, Ordering::SeqCst);
                }
            },
        )
        .expect_err("mid-pack cancel must fail");
        assert!(err.contains("取消"), "{err}");
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
        let _ = zw.finish();
    }

    // 3. Symlink/junction checks on export, import, validate_restore_target_path, resolve_safe_zip_dest
    if let Some(link_proj) = tmp.make_junction("link-proj", &outside_dir) {
        let exp_err = do_export_backup(
            ExportParams {
                save_path: tmp
                    .root
                    .join("sym-export.zip")
                    .to_string_lossy()
                    .to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![ProjectBackupInfo {
                    id: "sp".into(),
                    path: link_proj.to_string_lossy().to_string(),
                    name: "SymProj".into(),
                }],
                passphrase: None,
            },
            &tmp.root.join("missing-state.json"),
            |_| {},
        )
        .expect_err("symlink project dir must fail export");
        assert!(exp_err.contains("符号链接"), "{exp_err}");
        assert!(validate_restore_target_path(&link_proj.to_string_lossy()).is_err());

        let imp_err = do_import_backup(
            ImportParams {
                zip_path: cancel_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &link_proj,
            |_| {},
        )
        .expect_err("symlink app_state_dir must fail import");
        assert!(imp_err.contains("符号链接"), "{imp_err}");
    }

    let target_with_link = tmp.root.join("target-with-link");
    fs::create_dir_all(&target_with_link).expect("mkdir target");
    if let Some(_sub_link) = tmp.make_junction("target-with-link/esc", &outside_dir) {
        let canon = target_with_link.canonicalize().expect("canon target");
        let res = resolve_safe_zip_dest(&canon, "projects/p1/esc/evil.md", "projects/p1/");
        assert!(res.is_err());
    }
}

#[test]
fn wave3c_backup_global_rollback_and_unix_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let tmp = TempDirGuard::new("w3c-backup-rb");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.root).expect("grant tmp root");

    let g_zip = tmp.root.join("global-rb.zip");
    write_zip_entries(
        &g_zip,
        &[("global/app-state.json", Some(br#"{"k":"v"}"#.as_slice()))],
        CompressionMethod::Stored,
    );
    let mut g_archive =
        zip::ZipArchive::new(fs::File::open(&g_zip).expect("open g_zip")).expect("read g_zip");

    // any_failed = true -> finalize_cleanup without committing global state
    let prepared_a =
        super::super::backup_stage::stage_global_backup_data_with_integrity(&mut g_archive, None)
            .expect("stage global A");
    let live_a = tmp.root.join("live-a");
    fs::create_dir_all(&live_a).expect("mkdir live_a");
    fs::write(live_a.join("f.md"), b"old").expect("seed f.md");
    let src_a = tmp.root.join("src-a.tmp");
    fs::write(&src_a, b"new").expect("seed src-a");
    let (_w, journal_a) = super::super::backup_stage::commit_staged_entries_with_journal(
        &live_a,
        &tmp.root.join("st-a"),
        &tmp.root.join("st-a/backups"),
        &[(src_a, live_a.join("f.md"), false)],
    )
    .expect("commit journal A");
    let (as_a, ls_a) = commit_global_or_rollback_projects(
        Some(prepared_a),
        true,
        &[journal_a],
        &tmp.root.join("state-a"),
        &|_: &BackupProgressPayload| {},
    )
    .expect("any_failed skips global commit");
    assert!(as_a.is_none() && ls_a.is_none());

    // global commit fails & missing backup file triggers partial rollback preservation error
    let prepared_b =
        super::super::backup_stage::stage_global_backup_data_with_integrity(&mut g_archive, None)
            .expect("stage global B");
    let live_b = tmp.root.join("live-b");
    fs::create_dir_all(&live_b).expect("mkdir live_b");
    fs::write(live_b.join("f.md"), b"old-b").expect("seed f.md");
    let src_b = tmp.root.join("src-b.tmp");
    fs::write(&src_b, b"new-b").expect("seed src-b");
    let bak_dir_b = tmp.root.join("st-b/backups");
    let (_w, journal_b) = super::super::backup_stage::commit_staged_entries_with_journal(
        &live_b,
        &tmp.root.join("st-b"),
        &bak_dir_b,
        &[(src_b, live_b.join("f.md"), false)],
    )
    .expect("commit journal B");
    let _ = fs::remove_dir_all(&bak_dir_b);
    let file_as_state_dir = tmp.root.join("state-is-file");
    fs::write(&file_as_state_dir, b"blocker").expect("write blocker");
    let rb_err = commit_global_or_rollback_projects(
        Some(prepared_b),
        false,
        &[journal_b],
        &file_as_state_dir,
        &|_: &BackupProgressPayload| {},
    )
    .expect_err("global commit failure with broken backup must error");
    assert!(rb_err.contains("项目回滚部分失败"), "{rb_err}");

    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let real_state = tmp.root.join("real-state.json");
        fs::write(&real_state, "{}").expect("write state");
        let link_state = tmp.root.join("link-state.json");
        symlink(&real_state, &link_state).expect("symlink state");
        let state_err = do_export_backup(
            ExportParams {
                save_path: tmp.root.join("sym-state.zip").to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![],
                passphrase: None,
            },
            &link_state,
            |_| {},
        )
        .expect_err("symlink app_state_path must fail");
        assert!(state_err.contains("符号链接"), "{state_err}");

        let link_zip = tmp.root.join("link-backup.zip");
        symlink(&g_zip, &link_zip).expect("symlink zip");
        let zip_err = do_import_backup(
            ImportParams {
                zip_path: link_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::GlobalOnly,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
            &tmp.root.join("state-ok"),
            |_| {},
        )
        .expect_err("symlink zip_path must fail");
        assert!(zip_err.contains("符号链接"), "{zip_err}");

        let unreadable = tmp.root.join("unreadable-dir");
        fs::create_dir_all(unreadable.join("locked")).expect("mkdir locked");
        fs::set_permissions(unreadable.join("locked"), fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        if fs::read_dir(unreadable.join("locked")).is_err() {
            let mut cur = std::io::Cursor::new(Vec::<u8>::new());
            let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
            let walk_err = add_dir_to_zip_with_hashes(
                &mut zw,
                &unreadable,
                "projects/u",
                &mut 0usize,
                &mut 0u64,
                &mut Vec::new(),
                &AtomicBool::new(false),
                &mut BTreeMap::new(),
            )
            .expect_err("unreadable dir must fail walk");
            assert!(walk_err.contains("备份遍历失败"), "{walk_err}");
        }
        let _ = fs::set_permissions(unreadable.join("locked"), fs::Permissions::from_mode(0o755));
    }
}
