// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::{Cursor, Seek, SeekFrom, Write};

/// Latched failing `Write + Seek` double for `zip-9.1.2`.
/// Once `failed` flips true, `write`, `flush`, and `seek` ALL return `Err`,
/// avoiding `zip/src/write.rs:916` `debug_assert!` panics on `ZipWriter::drop`.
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
                "injected backup_stage w3c3 write fail {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other(
                "injected backup_stage w3c3 flush fail",
            ));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other(
                "injected backup_stage w3c3 seek fail",
            ));
        }
        self.inner.seek(pos)
    }
}

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-bstage-w3c3-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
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
fn w3c3_stream_file_to_zip_bounded_dyn_latched_writer_and_limits() {
    let dir = DirGuard::new("stream-dyn");
    let src = dir.0.join("chapter.md");
    fs::write(&src, b"Hello DynWriteSeek!").unwrap();
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);

    let mut saw_err = false;
    let mut saw_ok = false;
    for fail_at in 0..32 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = zip::ZipWriter::new(DynWriteSeek(&mut w));
        let mut total = 0u64;
        let mut hashes = BTreeMap::new();
        match stream_file_to_zip_bounded_with_limit(
            &mut zw,
            opts,
            &src,
            "p/chapter.md",
            &mut total,
            &mut hashes,
            1024,
        ) {
            Err(e) => {
                saw_err = true;
                assert!(
                    e.contains("创建 zip 文件条目失败") || e.contains("写入 zip 失败"),
                    "{e}"
                );
            }
            Ok(()) => {
                saw_ok = true;
                assert_eq!(
                    hashes.get("p/chapter.md").map(String::as_str),
                    Some(sha256_hex(b"Hello DynWriteSeek!").as_str())
                );
                break;
            }
        }
    }
    assert!(saw_err && saw_ok);
}

#[test]
fn w3c3_stage_zip_entries_rejects_oversize_sanitized_json_and_bad_jsonl() {
    let dir = DirGuard::new("stage-sanitize");
    let target = dir.0.join("live");
    let staging = dir.0.join("staging");
    fs::create_dir_all(&target).unwrap();
    let canon = target.canonicalize().unwrap();

    let big_len = (super::super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES as usize) + 1;
    let big_json = vec![b' '; big_len];
    let zip_path = dir.0.join("san.zip");
    write_zip(
        &zip_path,
        &[
            ("projects/p1/.novel/big.json", &big_json),
            ("projects/p1/.niko-buddy/bad.jsonl", b"{not-json\n"),
            (
                "projects/p1/.niko-buddy/ok.json",
                br#"{"apiKey":"sk-12345678901234567890","ok":true}"#,
            ),
        ],
    );

    // 1) oversized project JSON rejected before reading into sanitizer
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/.novel/big.json".to_string(),
            canon.join(".novel/big.json"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar,
            &planned,
            &canon,
            &staging,
            super::super::backup::MAX_BACKUP_ENTRY_BYTES,
            super::super::backup::MAX_BACKUP_TOTAL_BYTES,
            None,
        )
        .expect_err("oversized sanitized json must fail");
        assert!(err.contains("超过脱敏体积上限"), "{err}");
        assert!(!staging.join(".novel/big.json").exists());
    }

    // 2) corrupt project JSONL rejected and staged file removed
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/.niko-buddy/bad.jsonl".to_string(),
            canon.join(".niko-buddy/bad.jsonl"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar,
            &planned,
            &canon,
            &staging,
            super::super::backup::MAX_BACKUP_ENTRY_BYTES,
            super::super::backup::MAX_BACKUP_TOTAL_BYTES,
            None,
        )
        .expect_err("corrupt jsonl must fail");
        assert!(err.contains("JSON 解析失败"), "{err}");
        assert!(!staging.join(".niko-buddy/bad.jsonl").exists());
    }

    // 3) valid project JSON is sanitized in-place during staging
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/.niko-buddy/ok.json".to_string(),
            canon.join(".niko-buddy/ok.json"),
            false,
        )];
        let staged = stage_zip_entries_to_dir_with_integrity(
            &mut ar,
            &planned,
            &canon,
            &staging,
            super::super::backup::MAX_BACKUP_ENTRY_BYTES,
            super::super::backup::MAX_BACKUP_TOTAL_BYTES,
            None,
        )
        .expect("valid project json should stage");
        let text = fs::read_to_string(&staged[0].0).unwrap();
        assert!(!text.contains("apiKey"));
        assert!(text.contains("\"ok\": true"));
    }
}

#[test]
fn w3c3_prepare_project_staging_handles_empty_and_corrupt_crc() {
    let dir = DirGuard::new("prep-edges");
    let target = dir.0.join("live");
    fs::create_dir_all(&target).unwrap();

    // Empty planned entries -> Ok(None)
    let zip_path = dir.0.join("other.zip");
    write_zip(&zip_path, &[("projects/other/a.txt", b"hello")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        assert!(
            prepare_project_staging_from_zip(&mut ar, "projects/p1/", &target, None)
                .unwrap()
                .is_none()
        );
    }

    // Corrupted CRC payload triggers stage cleanup error path
    let sentinel = b"W3C3-CRC-CORRUPT-PAYLOAD-SENTINEL";
    let bad_zip = dir.0.join("bad_crc.zip");
    write_zip(&bad_zip, &[("projects/p1/a.txt", sentinel)]);
    let mut raw = fs::read(&bad_zip).unwrap();
    let pos = raw
        .windows(sentinel.len())
        .position(|w| w == sentinel)
        .expect("sentinel in stored zip");
    raw[pos] ^= 0x5A;
    fs::write(&bad_zip, &raw).unwrap();
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&bad_zip).unwrap()).unwrap();
        let err = prepare_project_staging_from_zip(&mut ar, "projects/p1/", &target, None)
            .err()
            .expect("corrupt crc must fail");
        assert!(err.contains("解压写入文件失败"), "{err}");
    }
}

#[test]
fn w3c3_commit_staged_entries_rollback_with_no_parent_backup_root() {
    let dir = DirGuard::new("commit-edges");
    let target = dir.0.join("live");
    fs::create_dir_all(&target).unwrap();
    let canon = target.canonicalize().unwrap();
    // Verifies commit_staged_entries_with_rollback succeeds on empty list
    let written = commit_staged_entries_with_rollback(&canon, &dir.0.join("bak"), &[])
        .expect("empty commit ok");
    assert_eq!(written, 0);
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_parent_and_rollback_remove_failure() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let dir = DirGuard::new("unix-stage");
    let target = dir.0.join("live");
    let outside = dir.0.join("outside");
    let staging = dir.0.join("staging");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // Symlink parent dir inside live target -> hits L276 and L906 closures
    let sym_parent = canon.join("sym_parent");
    symlink(&outside, &sym_parent).unwrap();
    let zip_path = dir.0.join("p.zip");
    write_zip(&zip_path, &[("projects/p1/sym_parent/a.txt", b"abc")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/sym_parent/a.txt".to_string(),
            sym_parent.join("a.txt"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar, &planned, &canon, &staging, 1024, 4096, None,
        )
        .expect_err("symlink parent must fail staging");
        assert!(err.contains("符号链接或重解析点"), "{err}");
    }

    let s_file = staging.join("s.txt");
    fs::write(&s_file, b"abc").unwrap();
    let err_commit = commit_staged_entries_with_rollback(
        &canon,
        &dir.0.join("bak"),
        &[(s_file, sym_parent.join("a.txt"), false)],
    )
    .expect_err("symlink parent must fail commit");
    assert!(
        err_commit.0.contains("符号链接或重解析点"),
        "{}",
        err_commit.0
    );

    // Symlink app-state.json rejected in commit_global_backup_data
    let state_dir = dir.0.join("state_dir");
    fs::create_dir_all(&state_dir).unwrap();
    symlink(
        outside.join("target.json"),
        state_dir.join("app-state.json"),
    )
    .unwrap();
    let g_zip = dir.0.join("global.zip");
    write_zip(&g_zip, &[("global/app-state.json", br#"{"ok":true}"#)]);
    let prepared = {
        let mut ar = zip::ZipArchive::new(fs::File::open(&g_zip).unwrap()).unwrap();
        stage_global_backup_data_with_integrity(&mut ar, None).unwrap()
    };
    let err_glob = commit_global_backup_data(prepared, &state_dir, &|_| {})
        .expect_err("symlink app-state.json must fail");
    assert!(err_glob.contains("符号链接或重解析点"), "{err_glob}");

    // Read-only subdir blocks checking live_dest during commit (non-root only)
    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }
    let locked = canon.join("locked");
    fs::create_dir_all(&locked).unwrap();
    let orig = fs::metadata(&locked).unwrap().permissions().mode();
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
    let _r = RestoreMode(locked.clone(), orig);
    if fs::symlink_metadata(locked.join("x.txt")).is_err() {
        let s2 = staging.join("s2.txt");
        fs::write(&s2, b"x").unwrap();
        let res = commit_staged_entries_with_rollback(
            &canon,
            &dir.0.join("bak2"),
            &[(s2, locked.join("x.txt"), false)],
        );
        assert!(res.is_err());
    }
}
