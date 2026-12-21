use super::*;
use std::io::{Cursor, Seek, SeekFrom};

struct FailingWriter {
    inner: Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl FailingWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for FailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!(
                "injected stage write fail {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected stage flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected stage seek fail"));
        }
        self.inner.seek(pos)
    }
}

fn write_test_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let f = fs::File::create(path).expect("create zip");
    let mut zw = zip::ZipWriter::new(f);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        zw.start_file(*name, opts).expect("start file");
        zw.write_all(data).expect("write data");
    }
    zw.finish().expect("finish zip");
}

#[test]
fn sha256_write_tap_propagates_write_error_and_flush() {
    let mut w = FailingWriter::new(1);
    let mut tap = Sha256WriteTap::new(&mut w);
    assert!(tap.flush().is_ok());
    assert!(tap.write(b"a").is_ok());
    assert!(tap.write(b"bc").is_err());
    assert!(tap.flush().is_err());
}

#[test]
fn stream_file_to_zip_bounded_with_limit_covers_errors() {
    let base = std::env::temp_dir().join(format!("niko-bstage-stream-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    let src = base.join("src.bin");
    fs::write(&src, b"hello world!").unwrap();
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    // 1) 超限
    {
        let mut cur = Cursor::new(Vec::new());
        let mut zw = zip::ZipWriter::new(DynWriteSeek(&mut cur));
        let mut total = 0u64;
        let mut hashes = BTreeMap::new();
        let err = stream_file_to_zip_bounded_with_limit(
            &mut zw,
            opts,
            &src,
            "p/src.bin",
            &mut total,
            &mut hashes,
            4,
        )
        .expect_err("oversized must fail");
        assert!(err.contains("超过单文件大小上限"), "{err}");
    }

    // 2) 总体积超限
    {
        let mut cur = Cursor::new(Vec::new());
        let mut zw = zip::ZipWriter::new(DynWriteSeek(&mut cur));
        let mut total = super::super::backup::MAX_BACKUP_TOTAL_BYTES;
        let mut hashes = BTreeMap::new();
        let err = stream_file_to_zip_bounded_with_limit(
            &mut zw,
            opts,
            &src,
            "p/src.bin",
            &mut total,
            &mut hashes,
            64,
        )
        .expect_err("total overflow must fail");
        assert!(err.contains("超过安全上限"), "{err}");
    }

    // 3) FailingWriter 命中 start_file 与 io::copy 错误
    let mut saw_err = false;
    let mut succeeded = false;
    for fail_at in 0..32 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = zip::ZipWriter::new(DynWriteSeek(&mut w));
        let mut total = 0u64;
        let mut hashes = BTreeMap::new();
        match stream_file_to_zip_bounded_with_limit(
            &mut zw,
            opts,
            &src,
            "p/src.bin",
            &mut total,
            &mut hashes,
            64,
        ) {
            Err(e) => {
                saw_err = true;
                assert!(
                    e.contains("创建 zip 文件条目失败") || e.contains("写入 zip 失败"),
                    "{e}"
                );
            }
            Ok(()) => {
                succeeded = true;
                break;
            }
        }
    }
    assert!(saw_err && succeeded);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn stage_zip_entries_to_dir_with_integrity_rejects_collisions_missing_and_bad_hashes() {
    let base = std::env::temp_dir().join(format!("niko-bstage-zip-{}", uuid::Uuid::new_v4()));
    let target = base.join("target");
    let staging = base.join("staging");
    fs::create_dir_all(&target).unwrap();
    let canon = target.canonicalize().unwrap();
    let zip_path = base.join("test.zip");
    write_test_zip(
        &zip_path,
        &[
            ("projects/p1/A.txt", b"hello"),
            ("projects/p1/.novel/bad.json", b"{not json"),
        ],
    );

    // 1) 大小写冲突
    {
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![
            ("projects/p1/A.txt".to_string(), canon.join("A.txt"), false),
            ("projects/p1/a.txt".to_string(), canon.join("a.txt"), false),
        ];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            None,
        )
        .expect_err("case collision must fail");
        assert!(err.contains("重复或大小写冲突"), "{err}");
    }

    // 2) zip 中缺少条目
    {
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/nope.txt".to_string(),
            canon.join("nope.txt"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            None,
        )
        .expect_err("missing entry must fail");
        assert!(err.contains("打开 zip 内文件"), "{err}");
    }

    // 3) 损坏项目 JSON 触发脱敏拦截并清理暂存
    {
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/.novel/bad.json".to_string(),
            canon.join(".novel/bad.json"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            None,
        )
        .expect_err("corrupt project json must fail");
        assert!(err.contains("JSON 解析失败"), "{err}");
    }

    // 4) SHA-256 未声明与不匹配
    {
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![("projects/p1/A.txt".to_string(), canon.join("A.txt"), false)];
        let empty_hashes = BTreeMap::new();
        let err_undeclared = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            Some(&empty_hashes),
        )
        .expect_err("undeclared entry must fail");
        assert!(
            err_undeclared.contains("未在 manifest.entry_sha256 中声明"),
            "{err_undeclared}"
        );

        let mut bad_hashes = BTreeMap::new();
        bad_hashes.insert("projects/p1/A.txt".to_string(), "0".repeat(64));
        let err_mismatch = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            Some(&bad_hashes),
        )
        .expect_err("mismatched hash must fail");
        assert!(
            err_mismatch.contains("SHA-256 完整性校验失败"),
            "{err_mismatch}"
        );
    }

    #[cfg(unix)]
    {
        let real = base.join("real.txt");
        fs::write(&real, b"r").unwrap();
        let link = canon.join("A.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![("projects/p1/A.txt".to_string(), link, false)];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut archive,
            &planned,
            &canon,
            &staging,
            1024,
            4096,
            None,
        )
        .expect_err("symlink target must fail");
        assert!(err.contains("符号链接或重解析点"), "{err}");
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn stage_and_commit_global_backup_data_cover_corrupt_and_fs_errors() {
    let base = std::env::temp_dir().join(format!("niko-bstage-glob-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    // 1) app-state.json 不是对象
    let z_arr = base.join("arr.zip");
    write_test_zip(&z_arr, &[("global/app-state.json", b"[1,2,3]")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_arr).unwrap()).unwrap();
        let err = stage_global_backup_data_with_integrity(&mut ar, None)
            .err()
            .expect("non-object app-state must fail");
        assert!(err.contains("应为 JSON 对象"), "{err}");
    }

    // 2) app-state.json 和 local-storage.json 损坏或 SHA-256 不匹配
    let z_bad_ls = base.join("bad-ls.zip");
    write_test_zip(&z_bad_ls, &[("global/local-storage.json", b"{bad")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_bad_ls).unwrap()).unwrap();
        let err = stage_global_backup_data_with_integrity(&mut ar, None)
            .err()
            .expect("corrupt local-storage must fail");
        assert!(err.contains("解析 local-storage.json 失败"), "{err}");

        let mut bad_hashes = BTreeMap::new();
        bad_hashes.insert("global/local-storage.json".to_string(), "f".repeat(64));
        let err_h = stage_global_backup_data_with_integrity(&mut ar, Some(&bad_hashes))
            .err()
            .expect("bad local-storage hash must fail");
        assert!(err_h.contains("SHA-256 完整性校验失败"), "{err_h}");
    }

    // 3) commit_global_backup_data: app_state_dir 是文件
    let z_ok = base.join("ok.zip");
    write_test_zip(
        &z_ok,
        &[
            (
                "global/app-state.json",
                br#"{"proxyConfig":{"x":1},"ok":true}"#,
            ),
            (
                "global/local-storage.json",
                br#"{"proxy_config":{"x":1},"k":"v"}"#,
            ),
        ],
    );
    let prepared = {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_ok).unwrap()).unwrap();
        stage_global_backup_data_with_integrity(&mut ar, None).expect("stage ok")
    };
    let blocking_dir = base.join("state-as-file");
    fs::write(&blocking_dir, b"x").unwrap();
    let err_commit = commit_global_backup_data(prepared, &blocking_dir, &|_| {})
        .expect_err("file as app_state_dir must fail");
    assert!(err_commit.contains("创建数据目录失败"), "{err_commit}");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn commit_staged_entries_and_journal_cover_errors_and_rollback() {
    let base = std::env::temp_dir().join(format!("niko-bstage-commit-{}", uuid::Uuid::new_v4()));
    let target = base.join("live");
    let staging = base.join("stage");
    let backup_root = staging.join("backups");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // 1) 提交列表重复/大小写冲突
    let err_dup = commit_staged_entries_with_journal(
        &canon,
        &staging,
        &backup_root,
        &[
            (staging.join("a"), canon.join("Foo.txt"), false),
            (staging.join("b"), canon.join("foo.txt"), false),
        ],
    );
    let msg = err_dup.err().expect("dup must fail").0;
    assert!(msg.contains("重复或大小写冲突"), "{msg}");

    // 2) backup_root 是文件
    let bad_bak_root = base.join("bak-is-file");
    fs::write(&bad_bak_root, b"x").unwrap();
    let msg2 = commit_staged_entries_with_journal(&canon, &staging, &bad_bak_root, &[])
        .err()
        .expect("file backup_root must fail")
        .0;
    assert!(msg2.contains("创建回滚备份目录失败"), "{msg2}");

    // 3) 提交中途缺失第二个 staged 文件 -> 触发回滚 created_files 与 backups
    let existing = canon.join("existing.txt");
    fs::write(&existing, b"original").unwrap();
    let s1 = staging.join("s1.txt");
    let s2 = staging.join("s2.txt");
    fs::write(&s1, b"updated").unwrap();
    fs::write(&s2, b"created").unwrap();
    let res = commit_staged_entries_with_journal(
        &canon,
        &staging,
        &backup_root,
        &[
            (s1, existing.clone(), false),
            (s2, canon.join("new.txt"), false),
            (
                staging.join("missing.txt"),
                canon.join("missing.txt"),
                false,
            ),
        ],
    );
    assert!(res.is_err());
    assert_eq!(fs::read(&existing).unwrap(), b"original");
    assert!(!canon.join("new.txt").exists());

    // 4) CommittedProjectJournal: 已消失的 created_file 忽略 NotFound，缺失的 bak 返回 preserved
    let missing_journal = CommittedProjectJournal {
        staging_root: base.join("j-root"),
        backups: vec![(canon.join("x.txt"), base.join("no-such-bak.bak"))],
        created_files: vec![canon.join("already-gone.txt")],
    };
    let preserved = missing_journal
        .rollback_and_cleanup()
        .expect_err("missing bak must report preserved");
    assert_eq!(preserved.len(), 1);

    let _ = fs::remove_dir_all(&base);
}
